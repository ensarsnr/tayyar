import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { safePost, type Resolver } from './safe-http.js';
import { checkTarget, type TargetPolicy, type TargetVerdict } from './target-policy.js';

/** Test receivers listen on loopback, which the real policy always refuses: delivery behaviour uses this check. */
const anyAddress = (): TargetVerdict => ({ ok: true });
const resolveTo =
  (...addresses: string[]): Resolver =>
  async () =>
    addresses.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
const realPolicy = (over: Partial<TargetPolicy> = {}) => {
  const policy: TargetPolicy = { allowPublic: true, entries: [], ownSubnets: [], ...over };
  return (url: URL) => (address: string) => checkTarget(url, address, policy);
};

describe('safePost', () => {
  let server: http.Server;
  let port: number;
  const hits: { path: string; headers: http.IncomingHttpHeaders; body: string }[] = [];

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        hits.push({ path: req.url ?? '', headers: req.headers, body: Buffer.concat(chunks).toString('utf8') });
        switch (req.url) {
          case '/ok':
            res.writeHead(200, { 'content-type': 'text/plain', 'set-cookie': 'a=b', 'x-request-id': 'r1' }).end('thanks');
            return;
          case '/redirect':
            res.writeHead(302, { location: `http://127.0.0.1:${port}/landing` }).end();
            return;
          case '/huge':
            res.writeHead(200, { 'content-type': 'text/plain' }).end('x'.repeat(1024 * 1024));
            return;
          case '/slow':
            return; // never answers
          default:
            res.writeHead(500).end('broken');
        }
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    port = (server.address() as AddressInfo).port;
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  });

  const post = (path: string, opts: Parameters<typeof safePost>[2] = {}, check: (a: string) => TargetVerdict = anyAddress) =>
    safePost({ url: new URL(`http://receiver.test:${port}${path}`), headers: { 'content-type': 'application/json', 'x-tayyar-event': 'ping' }, body: Buffer.from('{"a":1}') }, check, {
      resolver: resolveTo('127.0.0.1'),
      ...opts,
    });

  it('posts the body and headers and keeps a selection of response headers', async () => {
    const r = await post('/ok');
    expect(r).toMatchObject({ ok: true, status: 200, body: 'thanks', truncated: false, headers: { 'content-type': 'text/plain', 'x-request-id': 'r1' } });
    if (r.ok) expect(r.headers['set-cookie']).toBeUndefined();
    const hit = hits.at(-1)!;
    expect(hit).toMatchObject({ path: '/ok', body: '{"a":1}' });
    expect(hit.headers['x-tayyar-event']).toBe('ping');
    expect(hit.headers['content-length']).toBe('7');
  });

  it('reports a 3xx without following it', async () => {
    const before = hits.length;
    const r = await post('/redirect');
    expect(r).toMatchObject({ ok: true, status: 302 });
    expect(hits.length).toBe(before + 1);
    expect(hits.some((h) => h.path === '/landing')).toBe(false);
  });

  it('stops reading a huge response and stores only the first bytes', async () => {
    const r = await post('/huge');
    expect(r).toMatchObject({ ok: true, status: 200, truncated: true });
    if (r.ok) expect(r.body.length).toBe(4 * 1024);
  });

  it('gives up on a receiver that does not answer', async () => {
    const r = await post('/slow', { limits: { totalTimeoutMs: 300 } });
    expect(r).toMatchObject({ ok: false, error: 'timeout' });
    if (!r.ok) expect(r.durationMs).toBeLessThan(2_000);
  });

  it('reports a refused connection and a failed lookup', async () => {
    const closed = http.createServer();
    await new Promise<void>((r) => closed.listen(0, '127.0.0.1', r));
    const closedPort = (closed.address() as AddressInfo).port;
    await new Promise((r) => closed.close(r));
    const r = await safePost({ url: new URL(`http://receiver.test:${closedPort}/`), headers: {}, body: Buffer.alloc(0) }, anyAddress, { resolver: resolveTo('127.0.0.1') });
    expect(r).toMatchObject({ ok: false, error: 'connection_refused' });
    const dns = await post('/ok', {
      resolver: () => Promise.reject(new Error('NXDOMAIN')),
    });
    expect(dns).toMatchObject({ ok: false, error: 'dns_failed' });
  });

  describe('with the real target policy (SSRF)', () => {
    const url = (path: string) => new URL(`http://receiver.test:${port}${path}`);
    const send = (u: URL, resolver: Resolver, policy = realPolicy({ entries: [{ kind: 'host', value: 'receiver.test', allowHttp: true }] })) =>
      safePost({ url: u, headers: {}, body: Buffer.from('{}') }, policy(u), { resolver });

    it('refuses a name that resolves to loopback at connection time (DNS rebinding)', async () => {
      const before = hits.length;
      // When the webhook was saved, the name pointed at a public address; now it points at loopback.
      let calls = 0;
      const rebinding: Resolver = async () => [{ address: calls++ === 0 ? '93.184.215.14' : '127.0.0.1', family: 4 }];
      await rebinding('receiver.test');
      const r = await send(url('/ok'), rebinding);
      expect(r).toMatchObject({ ok: false, error: 'address_always_refused' });
      expect(hits.length).toBe(before);
    });

    it('refuses a name with one internal address among public ones', async () => {
      const r = await send(url('/ok'), resolveTo('93.184.215.14', '169.254.169.254'));
      expect(r).toMatchObject({ ok: false, error: 'address_always_refused' });
    });

    it('refuses literal internal addresses before connecting', async () => {
      const before = hits.length;
      for (const host of ['127.0.0.1', '[::1]', '[::ffff:127.0.0.1]', '169.254.169.254', '0.0.0.0']) {
        const u = new URL(`http://${host}:${port}/ok`);
        const r = await send(u, resolveTo('127.0.0.1'), realPolicy({ entries: [{ kind: 'cidr', value: '10.0.0.0/8', allowHttp: true }] }));
        expect(r).toMatchObject({ ok: false, error: 'address_always_refused' });
      }
      expect(hits.length).toBe(before);
    });

    it('refuses private addresses that are not on the list and plain http to public ones', async () => {
      const policy = realPolicy();
      expect(await send(url('/ok'), resolveTo('10.1.2.3'), policy)).toMatchObject({ ok: false, error: 'address_not_allowed' });
      expect(await send(url('/ok'), resolveTo('93.184.215.14'), policy)).toMatchObject({ ok: false, error: 'http_not_allowed' });
    });

    it('refuses user info in the URL', async () => {
      const r = await send(new URL(`http://user:pass@receiver.test:${port}/ok`), resolveTo('127.0.0.1'));
      expect(r).toMatchObject({ ok: false, error: 'scheme_not_allowed' });
    });
  });

  describe('TLS', () => {
    const openssl = spawnSync('openssl', ['version']).status === 0;
    let tlsServer: https.Server | undefined;
    let tlsPort = 0;
    let dir = '';

    beforeAll(async () => {
      if (!openssl) return;
      dir = mkdtempSync(join(tmpdir(), 'tayyar-hook-tls-'));
      const made = spawnSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '1', '-subj', '/CN=receiver.test', '-keyout', join(dir, 'key.pem'), '-out', join(dir, 'cert.pem')]);
      if (made.status !== 0) throw new Error(made.stderr.toString());
      tlsServer = https.createServer({ key: readFileSync(join(dir, 'key.pem')), cert: readFileSync(join(dir, 'cert.pem')) }, (_req, res) => res.end('ok'));
      await new Promise<void>((r) => tlsServer!.listen(0, '127.0.0.1', r));
      tlsPort = (tlsServer.address() as AddressInfo).port;
    });

    afterAll(async () => {
      if (tlsServer) await new Promise((r) => tlsServer!.close(r));
      if (dir) rmSync(dir, { recursive: true, force: true });
    });

    it.skipIf(!openssl)('does not accept a certificate it cannot verify', async () => {
      const r = await safePost({ url: new URL(`https://receiver.test:${tlsPort}/`), headers: {}, body: Buffer.from('{}') }, anyAddress, { resolver: resolveTo('127.0.0.1') });
      expect(r).toMatchObject({ ok: false, error: 'tls_error' });
    });
  });
});
