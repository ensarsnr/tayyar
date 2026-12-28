import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import { isIP, type LookupFunction } from 'node:net';
import { performance } from 'node:perf_hooks';
import type { TargetRefusal, TargetVerdict } from './target-policy.js';

/**
 * The only way a webhook request leaves the server (ADR-087 §3, §10).
 *
 * - The address the socket connects to is checked when the connection is
 *   made: the host is resolved by our own `lookup`, every resolved address is
 *   checked, and only then does the connection go ahead. A name that resolved
 *   to a public address when the webhook was saved and to an internal one
 *   now (DNS rebinding) is refused.
 * - No connection reuse (a fresh agent per request), no proxy, no redirects:
 *   a 3xx is the receiver's answer, not a new destination.
 * - TLS verification stays on; an internal CA comes from NODE_EXTRA_CA_CERTS.
 * - Connect, total and size limits, so a receiver cannot hold the sender.
 */

export type Resolver = (hostname: string) => Promise<LookupAddress[]>;

export interface SafeRequest {
  url: URL;
  headers: Record<string, string>;
  body: Buffer;
}

export interface SafeLimits {
  connectTimeoutMs: number;
  totalTimeoutMs: number;
  /** Response bytes read at most; the rest is not read. */
  maxReadBytes: number;
  /** Response bytes kept for the delivery log. */
  maxStoreBytes: number;
}

export const DEFAULT_LIMITS: SafeLimits = { connectTimeoutMs: 5_000, totalTimeoutMs: 10_000, maxReadBytes: 16 * 1024, maxStoreBytes: 4 * 1024 };

export type SafeErrorCode =
  | TargetRefusal
  | 'dns_failed'
  | 'connect_timeout'
  | 'timeout'
  | 'connection_refused'
  | 'connection_reset'
  | 'tls_error'
  | 'network_error';

export type SafeResponse =
  | { ok: true; status: number; headers: Record<string, string>; body: string; truncated: boolean; durationMs: number }
  | { ok: false; error: SafeErrorCode; durationMs: number };

/** Response headers worth keeping in the delivery log (no cookies). */
const KEPT_HEADERS = new Set(['content-type', 'content-length', 'date', 'server', 'location', 'retry-after', 'x-request-id']);

export const systemResolver: Resolver = (hostname) =>
  new Promise((resolve, reject) => {
    dnsLookup(hostname, { all: true, verbatim: true }, (err, addresses) => (err ? reject(err) : resolve(addresses)));
  });

class RefusedError extends Error {
  constructor(readonly reason: TargetRefusal) {
    super(reason);
  }
}

class DnsError extends Error {}

/** A `lookup` for `http.request` that hands out only addresses `check` accepts. */
function guardedLookup(resolver: Resolver, check: (address: string) => TargetVerdict): LookupFunction {
  return (hostname, options, callback) => {
    resolver(hostname).then(
      (all) => {
        const family = typeof options === 'object' && options.family ? Number(options.family) : 0;
        const candidates = family ? all.filter((a) => a.family === family) : all;
        if (candidates.length === 0) return callback(new DnsError(`no address for ${hostname}`), '', 0);
        // Every address must pass: a name that mixes a public and an internal
        // address is refused as a whole.
        for (const a of candidates) {
          const verdict = check(a.address);
          if (!verdict.ok) return callback(new RefusedError(verdict.reason), '', 0);
        }
        if (typeof options === 'object' && options.all) return (callback as unknown as (e: null, a: LookupAddress[]) => void)(null, candidates);
        return callback(null, candidates[0]!.address, candidates[0]!.family);
      },
      (err: unknown) => callback(new DnsError(err instanceof Error ? err.message : 'lookup failed'), '', 0),
    );
  };
}

function errorCode(err: unknown): SafeErrorCode {
  if (err instanceof RefusedError) return err.reason;
  if (err instanceof DnsError) return 'dns_failed';
  const code = (err as NodeJS.ErrnoException | undefined)?.code ?? '';
  if (code === 'ECONNREFUSED') return 'connection_refused';
  if (code === 'ECONNRESET' || code === 'EPIPE') return 'connection_reset';
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return 'dns_failed';
  if (/CERT|SSL|TLS|SELF_SIGNED|UNABLE_TO_VERIFY|HOSTNAME|ALTNAME/i.test(code)) return 'tls_error';
  return 'network_error';
}

/**
 * POSTs `req.body` to `req.url`. `check` decides per address (the target
 * policy bound to the current administrator settings). Never throws.
 */
export function safePost(req: SafeRequest, check: (address: string) => TargetVerdict, opts: { resolver?: Resolver; limits?: Partial<SafeLimits> } = {}): Promise<SafeResponse> {
  const limits = { ...DEFAULT_LIMITS, ...opts.limits };
  const started = performance.now();
  const elapsed = () => Math.round(performance.now() - started);

  return new Promise<SafeResponse>((resolve) => {
    let settled = false;
    let total: NodeJS.Timeout | undefined;
    let connect: NodeJS.Timeout | undefined;
    const finish = (r: SafeResponse) => {
      if (settled) return;
      settled = true;
      clearTimeout(total);
      clearTimeout(connect);
      resolve(r);
    };

    const { url } = req;
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return finish({ ok: false, error: 'scheme_not_allowed', durationMs: 0 });
    if (url.username || url.password) return finish({ ok: false, error: 'scheme_not_allowed', durationMs: 0 });

    // A literal address never reaches `lookup`: check it here.
    const literal = url.hostname.startsWith('[') ? url.hostname.slice(1, -1) : url.hostname;
    if (isIP(literal) !== 0) {
      const verdict = check(literal);
      if (!verdict.ok) return finish({ ok: false, error: verdict.reason, durationMs: 0 });
    }

    const transport = url.protocol === 'https:' ? https : http;
    const request = transport.request(url, {
      method: 'POST',
      headers: { ...req.headers, 'content-length': String(req.body.length) },
      agent: false,
      lookup: guardedLookup(opts.resolver ?? systemResolver, check),
      // TLS verification is never turned off (ADR-087 §3).
      rejectUnauthorized: true,
    });

    const fail = (err: unknown) => finish({ ok: false, error: errorCode(err), durationMs: elapsed() });
    total = setTimeout(() => {
      finish({ ok: false, error: 'timeout', durationMs: elapsed() });
      request.destroy();
    }, limits.totalTimeoutMs);
    connect = setTimeout(() => {
      finish({ ok: false, error: 'connect_timeout', durationMs: elapsed() });
      request.destroy();
    }, limits.connectTimeoutMs);

    request.on('socket', (socket) => {
      const connected = () => clearTimeout(connect);
      if (!socket.connecting) connected();
      socket.once(url.protocol === 'https:' ? 'secureConnect' : 'connect', connected);
    });
    request.on('error', fail);
    request.on('response', (res) => {
      clearTimeout(connect);
      const chunks: Buffer[] = [];
      let read = 0;
      let truncated = false;
      const done = () => {
        const all = Buffer.concat(chunks);
        const headers: Record<string, string> = {};
        for (const [k, v] of Object.entries(res.headers)) {
          if (KEPT_HEADERS.has(k) && v !== undefined) headers[k] = Array.isArray(v) ? v.join(', ') : v;
        }
        finish({
          ok: true,
          status: res.statusCode ?? 0,
          headers,
          body: all.subarray(0, limits.maxStoreBytes).toString('utf8'),
          truncated: truncated || all.length > limits.maxStoreBytes,
          durationMs: elapsed(),
        });
      };
      res.on('data', (chunk: Buffer) => {
        if (read >= limits.maxReadBytes) return;
        const room = limits.maxReadBytes - read;
        chunks.push(chunk.length > room ? chunk.subarray(0, room) : chunk);
        read += Math.min(chunk.length, room);
        if (read >= limits.maxReadBytes) {
          truncated = true;
          done();
          res.destroy();
        }
      });
      res.on('end', done);
      res.on('error', (err) => (settled ? undefined : fail(err)));
    });
    request.end(req.body);
  });
}
