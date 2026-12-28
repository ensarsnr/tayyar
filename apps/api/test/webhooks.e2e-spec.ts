import { spawnSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import { BlockList, type AddressInfo } from 'node:net';
import request from 'supertest';
import { RepositorySchema, WebhookDeliveryDetailSchema, WebhookDeliveryListSchema, WebhookSchema, WebhookWithSecretSchema, webhooksPath, commitStatusWritePath, WEBHOOK_ADMIN_PATHS } from '@tayyar/shared';
import type { User } from '../src/generated/prisma/client.js';
import { RepoStorage } from '../src/modules/git/repo-storage.js';
import { ownSubnets } from '../src/modules/webhooks/target-policy.js';
import { WebhookEmitter } from '../src/modules/webhooks/webhook-emitter.js';
import { WEBHOOK_HTTP_OPTIONS, WebhookSenderJobs } from '../src/modules/webhooks/webhook-sender.jobs.js';
import { WebhookPayloadRenderer } from '../src/modules/webhooks/webhook-payload.js';
import { WebhookTargetsService } from '../src/modules/webhooks/webhook-targets.service.js';
import { PrismaService } from '../src/core/prisma/prisma.service.js';
import { APP_CONFIG } from '../src/core/config/config.module.js';
import { SchedulerRegistry } from '@nestjs/schedule';
import { CleanupJobs } from '../src/core/scheduler/cleanup.jobs.js';
import { activeSession, as, createTestApp, createUser, type TestApp } from './helpers/app.js';
import { commitFiles, gitSync } from './helpers/git-fixture.js';

interface Hit {
  path: string;
  headers: IncomingHttpHeaders;
  body: string;
}

/** The documented receiver check (docs: verifying a delivery). */
function verify(secret: string, headers: IncomingHttpHeaders, body: string, now = Math.floor(Date.now() / 1000)): boolean {
  const timestamp = Number(headers['x-tayyar-timestamp']);
  if (!Number.isInteger(timestamp) || Math.abs(now - timestamp) > 300) return false;
  const expected = `sha256=${createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')}`;
  const given = String(headers['x-tayyar-signature-256'] ?? '');
  return given.length === expected.length && createHmac('sha256', 'k').update(given).digest().equals(createHmac('sha256', 'k').update(expected).digest());
}

/**
 * Phase 23 webhooks (ADR-087): the administrator's target settings, the
 * management API, events written in the business transaction, signed
 * deliveries with retries, and the external commit status API. The receiver
 * listens on loopback, which only the DI test seam lets through.
 */
describe('Webhooks (e2e)', () => {
  let t: TestApp;
  let receiver: Server;
  let port = 0;
  const hits: Hit[] = [];
  let owner: User;
  let admin: ReturnType<typeof as>;
  let o: ReturnType<typeof as>;
  let fullName: string;
  let repositoryId: string;
  let gitDir: string;
  let main: string;
  let sender: WebhookSenderJobs;

  const url = (path: string) => `http://receiver.test:${port}${path}`;
  const hooks = () => webhooksPath(fullName);
  const send = () => sender.sendNow();
  const lastHit = () => hits.at(-1)!;
  const makeDue = () => t.prisma.webhookDelivery.updateMany({ where: { status: 'PENDING' }, data: { nextAttemptAt: new Date(Date.now() - 1000) } });

  beforeAll(async () => {
    receiver = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        hits.push({ path: req.url ?? '', headers: req.headers, body: Buffer.concat(chunks).toString('utf8') });
        if (req.url?.startsWith('/fail')) res.writeHead(500).end('nope');
        else if (req.url?.startsWith('/moved')) res.writeHead(301, { location: 'http://169.254.169.254/' }).end();
        else res.writeHead(200, { 'content-type': 'text/plain' }).end('ok');
      });
    });
    await new Promise<void>((r) => receiver.listen(0, '127.0.0.1', r));
    port = (receiver.address() as AddressInfo).port;
    t = await createTestApp({ SCHEDULER_ENABLED: false }, false, {
      providers: [
        {
          provide: WEBHOOK_HTTP_OPTIONS,
          useValue: {
            resolver: async (host: string) => (host === 'receiver.test' ? [{ address: '127.0.0.1', family: 4 }] : host === 'public.example' ? [{ address: '93.184.215.14', family: 4 }] : []),
            testReceiverAddresses: ['127.0.0.1'],
            limits: { totalTimeoutMs: 2_000, connectTimeoutMs: 1_000 },
          },
        },
      ],
    });
    sender = t.app.get(WebhookSenderJobs);
    owner = await createUser(t);
    await t.prisma.namespace.create({ data: { path: owner.username, kind: 'USER', userId: owner.id } });
    o = as(t, await activeSession(t, owner));
    admin = as(t, await activeSession(t, await createUser(t, { role: 'ADMIN' })));
    const repo = RepositorySchema.parse((await o.post(`/api/v1/repos/${owner.username}`, { slug: 'hooks' }).expect(201)).body);
    fullName = repo.fullName;
    repositoryId = repo.id;
    gitDir = t.app.get(RepoStorage).pathFor(repo.id);
    main = commitFiles(gitDir, [{ path: 'README.md', content: '# hooks\n' }], { branch: 'main' });
    // The settings are one row for the whole e2e database: start from "off".
    await t.prisma.webhookAllowedTarget.deleteMany({});
    await t.prisma.webhookSettings.update({ where: { id: 1 }, data: { allowPublic: false } });
  });

  afterAll(async () => {
    await t.prisma.webhookAllowedTarget.deleteMany({});
    await t.prisma.webhookSettings.update({ where: { id: 1 }, data: { allowPublic: false } });
    await t.close();
    receiver.closeAllConnections();
    await new Promise((r) => receiver.close(r));
  });

  it('V1: nothing can be added while the administrator allowed nothing', async () => {
    expect((await o.post(hooks(), { url: url('/ok') }).expect(409)).body.message).toBe('webhooks_disabled');
    const settings = (await admin.get(WEBHOOK_ADMIN_PATHS.settings).expect(200)).body;
    expect(settings).toMatchObject({ allowPublic: false, targets: [] });
  });

  it('only an ADMIN changes the targets; patterns are validated; changes are audited', async () => {
    await o.post(WEBHOOK_ADMIN_PATHS.targets, { pattern: 'receiver.test' }).expect(403);
    const auditor = as(t, await activeSession(t, await createUser(t, { role: 'AUDITOR' })));
    await auditor.get(WEBHOOK_ADMIN_PATHS.settings).expect(200);
    await auditor.put(WEBHOOK_ADMIN_PATHS.settings, { allowPublic: true }).expect(403);
    for (const pattern of ['127.0.0.1', '169.254.169.254', 'localhost', '*.com', '10.0.0.0/4']) {
      expect((await admin.post(WEBHOOK_ADMIN_PATHS.targets, { pattern }).expect(400)).body.message).toBe('webhook_target_invalid');
    }
    const added = (await admin.post(WEBHOOK_ADMIN_PATHS.targets, { pattern: 'Receiver.Test', allowHttp: true, note: 'e2e' }).expect(201)).body;
    expect(added).toMatchObject({ pattern: 'receiver.test', kind: 'host', allowHttp: true });
    await admin.post(WEBHOOK_ADMIN_PATHS.targets, { pattern: 'receiver.test' }).expect(409);
    const audit = await t.prisma.auditLog.findFirstOrThrow({ where: { action: 'admin.webhook_targets.updated' }, orderBy: { seq: 'desc' } });
    expect(audit.metadata).toMatchObject({ change: 'added', pattern: 'receiver.test' });
  });

  it('only maintainers manage webhooks; a token cannot', async () => {
    const dev = await createUser(t);
    await o.post(`/api/v1/repos/${fullName}/collaborators`, { username: dev.username, role: 'DEVELOPER' }).expect(201);
    const d = as(t, await activeSession(t, dev));
    await d.get(hooks()).expect(403);
    await d.post(hooks(), { url: url('/ok') }).expect(403);
    const stranger = as(t, await activeSession(t, await createUser(t)));
    await stranger.get(hooks()).expect(404);
    await request(t.http).get(hooks()).expect(401);
    const pat = (await o.post('/api/v1/auth/tokens', { name: 'api', scopes: ['api:write'], expiresInDays: 1 }).expect(201)).body.token as string;
    expect((await request(t.http).get(hooks()).set('Authorization', `Bearer ${pat}`).expect(401)).body.message).toBe('pat_not_allowed');
  });

  let hookId = '';
  let secret = '';

  it('V6: the secret is shown once, never again; audit keeps scheme and host only', async () => {
    const created = WebhookWithSecretSchema.parse((await o.post(hooks(), { url: url('/ok/TOPSECRETPATH?token=QUERYTOKEN'), events: ['push', 'pull_request', 'issues', 'comment', 'release', 'status'] }).expect(201)).body);
    hookId = created.webhook.id;
    secret = created.secret;
    expect(secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const listed = (await o.get(hooks()).expect(200)).body;
    expect(JSON.stringify(listed)).not.toContain(secret);
    WebhookSchema.parse(listed[0]);
    const row = await t.prisma.webhook.findUniqueOrThrow({ where: { id: hookId } });
    expect(Buffer.from(row.secretCiphertext).includes(Buffer.from(secret))).toBe(false);
    const audit = await t.prisma.auditLog.findFirstOrThrow({ where: { action: 'webhook.created', targetId: hookId } });
    expect(audit.metadata).toMatchObject({ url: `http://receiver.test:${port}` });
    expect(JSON.stringify(audit.metadata)).not.toMatch(/TOPSECRETPATH|QUERYTOKEN/);
  });

  it('V5: the ping on creation arrives signed; the documented check accepts it and rejects tampering', async () => {
    const before = hits.length;
    expect(await send()).toMatchObject({ succeeded: 1 });
    expect(hits.length).toBe(before + 1);
    const hit = lastHit();
    expect(hit.path).toBe('/ok/TOPSECRETPATH?token=QUERYTOKEN');
    expect(hit.headers['x-tayyar-event']).toBe('ping');
    expect(hit.headers['x-tayyar-hook']).toBe(hookId);
    expect(hit.headers['user-agent']).toBe('Tayyar-Hookshot/1');
    expect(verify(secret, hit.headers, hit.body)).toBe(true);
    expect(verify(secret, hit.headers, hit.body.replace('ping', 'pong'))).toBe(false);
    expect(verify(secret, hit.headers, hit.body, Math.floor(Date.now() / 1000) + 3600)).toBe(false);
    expect(verify('wrong', hit.headers, hit.body)).toBe(false);
    expect(JSON.parse(hit.body)).toMatchObject({ schemaVersion: 1, event: 'ping', hook: { id: hookId }, repository: { fullName } });
    const deliveries = WebhookDeliveryListSchema.parse((await o.get(`${hooks()}/${hookId}/deliveries`).expect(200)).body);
    expect(deliveries.items[0]).toMatchObject({ event: 'ping', status: 'SUCCEEDED', attempts: 1, responseStatus: 200 });
    const detail = WebhookDeliveryDetailSchema.parse((await o.get(`${hooks()}/${hookId}/deliveries/${deliveries.items[0]!.id}`).expect(200)).body);
    expect(detail.requestBody).toBe(hit.body);
    expect(detail.responseBody).toBe('ok');
    expect(JSON.stringify(detail)).not.toContain(secret);
  });

  it('V5: the documented verification examples (Node, Python, shell) accept a real delivery and refuse a changed one', async () => {
    await o.post(`${hooks()}/${hookId}/test`).expect(202);
    await send();
    const hit = lastHit();
    const dir = mkdtempSync(join(tmpdir(), 'tayyar-hook-verify-'));
    try {
      writeFileSync(join(dir, 'body'), hit.body);
      writeFileSync(join(dir, 'changed'), hit.body.replace('ping', 'pong'));
      const examples = join(import.meta.dirname, '../../../docs/integrations/webhook-verify');
      const runners: [string, string[]][] = [[process.execPath, [join(examples, 'verify.mjs')]]];
      if (spawnSync('python3', ['--version']).status === 0) runners.push(['python3', [join(examples, 'verify.py')]]);
      if (spawnSync('openssl', ['version']).status === 0) runners.push(['sh', [join(examples, 'verify.sh')]]);
      expect(runners.length).toBeGreaterThanOrEqual(1);
      const env = { PATH: process.env.PATH ?? '', TAYYAR_WEBHOOK_SECRET: secret };
      const ts = String(hit.headers['x-tayyar-timestamp']);
      const sig = String(hit.headers['x-tayyar-signature-256']);
      for (const [cmd, args] of runners) {
        expect(spawnSync(cmd, [...args, ts, sig, join(dir, 'body')], { env }).status, `${cmd} accepts`).toBe(0);
        expect(spawnSync(cmd, [...args, ts, sig, join(dir, 'changed')], { env }).status, `${cmd} refuses a changed body`).toBe(1);
        expect(spawnSync(cmd, [...args, String(Number(ts) - 3600), sig, join(dir, 'body')], { env }).status, `${cmd} refuses an old timestamp`).toBe(1);
        expect(spawnSync(cmd, [...args, ts, sig, join(dir, 'body')], { env: { ...env, TAYYAR_WEBHOOK_SECRET: 'wrong' } }).status, `${cmd} refuses another secret`).toBe(1);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('V3: a web commit sends one push with its commits, and no e-mail address', async () => {
    const res = await o
      .post(`/api/v1/repos/${fullName}/commits`, { branch: 'main', baseOid: main, message: 'Web commit', changes: [{ op: 'put', path: 'a.txt', encoding: 'utf8', content: 'a\n' }], target: { kind: 'direct' } })
      .expect(201);
    const after = res.body.commit?.oid ?? gitSync(gitDir, ['rev-parse', 'refs/heads/main']).trim();
    const events = await t.prisma.webhookEvent.findMany({ where: { repositoryId, event: 'push' } });
    expect(events).toHaveLength(1);
    await send();
    const payload = JSON.parse(lastHit().body);
    expect(lastHit().headers['x-tayyar-event']).toBe('push');
    expect(payload).toMatchObject({ event: 'push', action: 'updated', ref: 'refs/heads/main', before: main, after, totalCommits: 1, commits: [{ id: after, message: 'Web commit' }], sender: { username: owner.username } });
    expect(lastHit().body).not.toMatch(/@example\.invalid/);
    main = after;
  });

  it('V3: issue and comment events, one per action; nothing for unsubscribed events', async () => {
    const issue = (await o.post(`/api/v1/repos/${fullName}/issues`, { title: 'Bir sorun', body: 'Açıklama' }).expect(201)).body;
    await o.post(`/api/v1/repos/${fullName}/issues/${issue.number}/comments`, { body: 'Bir yorum' }).expect(201);
    await o.post(`/api/v1/repos/${fullName}/issues/${issue.number}/close`, { closeReason: 'completed' }).expect(200);
    const events = await t.prisma.webhookEvent.findMany({ where: { repositoryId, event: { in: ['issues', 'comment'] } }, orderBy: { createdAt: 'asc' } });
    expect(events.map((e) => `${e.event}.${e.action}`)).toEqual(['issues.opened', 'comment.created', 'issues.closed']);
    const before = hits.length;
    await send();
    // Deliveries go out in parallel: order is not guaranteed (ADR-087 §10).
    const sent = hits.slice(before).map((h) => JSON.parse(h.body) as { event: string; action: string });
    expect(sent.map((p) => `${p.event}.${p.action}`).sort()).toEqual(['comment.created', 'issues.closed', 'issues.opened']);
    expect(sent.find((p) => p.action === 'closed')).toMatchObject({ issue: { number: issue.number, state: 'closed', closeReason: 'completed' } });
    expect(sent.find((p) => p.event === 'comment')).toMatchObject({ comment: { body: 'Bir yorum' }, issue: { number: issue.number } });
    // pull_request_review is not subscribed
    expect(await t.prisma.webhookEvent.count({ where: { repositoryId, event: 'pull_request_review' } })).toBe(0);
  });

  it('V3: a rolled-back change leaves no event; an inactive webhook gets none', async () => {
    const emitter = t.app.get(WebhookEmitter);
    const before = await t.prisma.webhookEvent.count();
    await expect(
      t.prisma.$transaction(async (tx) => {
        await emitter.push(tx, { repositoryId, actorId: owner.id, ref: 'refs/heads/main', before: main, after: main.replace(/^./, 'f') });
        throw new Error('rollback');
      }),
    ).rejects.toThrow('rollback');
    expect(await t.prisma.webhookEvent.count()).toBe(before);

    await o.patch(`${hooks()}/${hookId}`, { active: false }).expect(200);
    await t.prisma.$transaction((tx) => emitter.push(tx, { repositoryId, actorId: owner.id, ref: 'refs/heads/x', before: '0'.repeat(40), after: main }));
    expect(await t.prisma.webhookEvent.count()).toBe(before);
    await o.patch(`${hooks()}/${hookId}`, { active: true }).expect(200);
  });

  it('retries a failing receiver on schedule, then gives up after 6 attempts; redelivery sends the same body', async () => {
    const failing = WebhookWithSecretSchema.parse((await o.post(hooks(), { url: url('/fail'), events: ['push'] }).expect(201)).body);
    for (let attempt = 1; attempt <= 6; attempt++) {
      await makeDue();
      await send();
      const d = await t.prisma.webhookDelivery.findFirstOrThrow({ where: { webhookId: failing.webhook.id } });
      expect(d.attempts).toBe(attempt);
      expect(d.responseStatus).toBe(500);
      expect(d.errorCode).toBe('http_status');
      if (attempt < 6) {
        expect(d.status).toBe('PENDING');
        const minutes = [1, 5, 30, 120, 360][attempt - 1]!;
        expect(d.nextAttemptAt.getTime() - Date.now()).toBeGreaterThan((minutes - 1) * 60_000);
      } else expect(d.status).toBe('FAILED');
    }
    const hook = WebhookSchema.parse((await o.get(`${hooks()}/${failing.webhook.id}`).expect(200)).body);
    expect(hook.failing).toBe(true);

    const original = await t.prisma.webhookDelivery.findFirstOrThrow({ where: { webhookId: failing.webhook.id } });
    await o.patch(`${hooks()}/${failing.webhook.id}`, { url: url('/ok/again') }).expect(200);
    const re = (await o.post(`${hooks()}/${failing.webhook.id}/deliveries/${original.id}/redeliver`).expect(202)).body;
    expect(re).toMatchObject({ redeliveryOf: original.id, status: 'PENDING' });
    await send();
    expect(lastHit().path).toBe('/ok/again');
    const firstBody = (await t.prisma.webhookEvent.findUniqueOrThrow({ where: { id: original.eventId } })).body;
    expect(lastHit().body).toBe(Buffer.from(firstBody!).toString('utf8'));
    expect(verify(failing.secret, lastHit().headers, lastHit().body)).toBe(true);
    await o.delete(`${hooks()}/${failing.webhook.id}`).expect(204);
  });

  it('V2: redirects are not followed; a target removed by the administrator is refused at send time', async () => {
    const moved = WebhookWithSecretSchema.parse((await o.post(hooks(), { url: url('/moved'), events: ['push'] }).expect(201)).body);
    const before = hits.length;
    await send();
    expect(hits.length).toBe(before + 1); // only the 301, never the Location
    const d = await t.prisma.webhookDelivery.findFirstOrThrow({ where: { webhookId: moved.webhook.id } });
    expect(d).toMatchObject({ responseStatus: 301, errorCode: 'redirect_not_followed', status: 'PENDING' });

    const target = await t.prisma.webhookAllowedTarget.findFirstOrThrow({ where: { pattern: 'receiver.test' } });
    // the test seam lets loopback through, so take it away and use a name that resolves to a public address
    await o.patch(`${hooks()}/${moved.webhook.id}`, { url: url('/x') }).expect(200);
    await admin.delete(`${WEBHOOK_ADMIN_PATHS.targets}/${target.id}`).expect(204);
    expect((await o.post(hooks(), { url: url('/ok') }).expect(409)).body.message).toBe('webhooks_disabled');
    await admin.put(WEBHOOK_ADMIN_PATHS.settings, { allowPublic: true }).expect(200);
    expect((await o.post(hooks(), { url: 'http://public.example/hook' }).expect(400)).body.message).toBe('http_not_allowed');
    expect((await o.post(hooks(), { url: 'https://unknown.example/hook' }).expect(400)).body.message).toBe('webhook_url_unresolvable');
    expect((await o.post(hooks(), { url: 'https://169.254.169.254/latest' }).expect(400)).body.message).toBe('address_always_refused');
    // a private address on none of this machine's networks (CI runners sit in 10.x themselves)
    const own = new BlockList();
    for (const n of ownSubnets()) own.addSubnet(n.address, n.prefix, n.family);
    const privateAddress = ['10.255.254.1', '172.31.254.1', '192.168.254.1', '100.127.254.1'].find((a) => !own.check(a, 'ipv4'))!;
    expect((await o.post(hooks(), { url: `https://${privateAddress}/hook` }).expect(400)).body.message).toBe('address_not_allowed');
    await admin.post(WEBHOOK_ADMIN_PATHS.targets, { pattern: 'receiver.test', allowHttp: true }).expect(201);
    await o.delete(`${hooks()}/${moved.webhook.id}`).expect(204);
  });

  it('V7: a token with only repository:status posts statuses and nothing else; ci/… is reserved', async () => {
    const ci = await createUser(t);
    await o.post(`/api/v1/repos/${fullName}/collaborators`, { username: ci.username, role: 'DEVELOPER' }).expect(201);
    const c = as(t, await activeSession(t, ci));
    const token = (await c.post('/api/v1/auth/tokens', { name: 'ci-bot', scopes: ['repository:status'], expiresInDays: 1 }).expect(201)).body.token as string;
    const bearer = (r: request.Test) => r.set('Authorization', `Bearer ${token}`);

    const posted = await bearer(request(t.http).post(commitStatusWritePath(fullName, main))).send({ state: 'success', context: 'jenkins/build', description: 'Geçti', targetUrl: 'https://ci.example/1' }).expect(201);
    expect(posted.body).toMatchObject({ context: 'jenkins/build', state: 'success' });
    const row = await t.prisma.commitStatus.findFirstOrThrow({ where: { repositoryId, sha: main, context: 'jenkins/build' } });
    expect(row.createdById).toBe(ci.id);
    const statuses = (await o.get(`/api/v1/repos/${fullName}/commits/${main}/statuses`).expect(200)).body;
    expect(statuses.statuses).toEqual(expect.arrayContaining([expect.objectContaining({ context: 'jenkins/build', state: 'success' })]));

    for (const context of ['ci', 'ci/build', 'CI/test']) {
      expect((await bearer(request(t.http).post(commitStatusWritePath(fullName, main))).send({ state: 'success', context }).expect(409)).body.message).toBe('status_context_reserved');
    }
    expect((await bearer(request(t.http).post(commitStatusWritePath(fullName, 'f'.repeat(40)))).send({ state: 'success', context: 'x' }).expect(404)).body.message).toBe('commit_not_found');
    // nothing else: no reading, no writing elsewhere
    expect((await bearer(request(t.http).get(`/api/v1/repos/${fullName}`)).expect(403)).body.message).toBe('insufficient_scope');
    expect((await bearer(request(t.http).post(`/api/v1/repos/${fullName}/issues`)).send({ title: 'x', body: '' }).expect(403)).body.message).toBe('insufficient_scope');
    // a reporter cannot write statuses even with the scope
    const reporter = await createUser(t);
    await o.post(`/api/v1/repos/${fullName}/collaborators`, { username: reporter.username, role: 'REPORTER' }).expect(201);
    const r = as(t, await activeSession(t, reporter));
    const rToken = (await r.post('/api/v1/auth/tokens', { name: 'ci-bot', scopes: ['repository:status'], expiresInDays: 1 }).expect(201)).body.token as string;
    await request(t.http).post(commitStatusWritePath(fullName, main)).set('Authorization', `Bearer ${rToken}`).send({ state: 'success', context: 'x' }).expect(403);

    // the status is an event too
    await send();
    const payload = JSON.parse(lastHit().body);
    expect(payload).toMatchObject({ event: 'status', sha: main, context: 'jenkins/build', state: 'success', sender: { username: ci.username } });
  });

  it('V3: pull request opened, synchronize and merged; a release publishes its tag as a push', async () => {
    const feature = commitFiles(gitDir, [{ path: 'README.md', content: '# hooks\n' }, { path: 'a.txt', content: 'a\n' }, { path: 'f.txt', content: 'f\n' }], { branch: 'feature', parent: main });
    const pr = (await o.post(`/api/v1/repos/${fullName}/pulls`, { title: 'Özellik', source: 'feature', target: 'main' }).expect(201)).body;
    const res = await o
      .post(`/api/v1/repos/${fullName}/commits`, { branch: 'feature', baseOid: feature, message: 'Bir daha', changes: [{ op: 'put', path: 'g.txt', encoding: 'utf8', content: 'g\n' }], target: { kind: 'direct' } })
      .expect(201);
    expect(res.status).toBe(201);
    const head = (await o.get(`/api/v1/repos/${fullName}/pulls/${pr.number}`).expect(200)).body;
    await o.post(`/api/v1/repos/${fullName}/pulls/${pr.number}/merge`, { method: 'merge', expectedHeadOid: head.headOid }).expect(200);
    const prEvents = await t.prisma.webhookEvent.findMany({ where: { repositoryId, event: 'pull_request' }, orderBy: { createdAt: 'asc' } });
    expect(prEvents.map((e) => e.action)).toEqual(['opened', 'synchronize', 'merged']);
    // the merge moved main: one push for it (plus the feature push before)
    const pushes = await t.prisma.webhookEvent.findMany({ where: { repositoryId, event: 'push' }, orderBy: { createdAt: 'asc' } });
    expect(pushes.slice(-2).map((e) => (e.data as { ref: string }).ref)).toEqual(['refs/heads/feature', 'refs/heads/main']);

    await o.post(`/api/v1/repos/${fullName}/releases`, { tagName: 'v1.0.0', target: 'main', title: 'Birinci', notes: 'Notlar' }).expect(201);
    const release = await t.prisma.webhookEvent.findFirstOrThrow({ where: { repositoryId, event: 'release' } });
    expect(release.action).toBe('published');
    const tagPush = await t.prisma.webhookEvent.findFirstOrThrow({ where: { repositoryId, event: 'push', action: 'created' }, orderBy: { createdAt: 'desc' } });
    expect(tagPush.data).toMatchObject({ ref: 'refs/tags/v1.0.0', created: true });
    const before = hits.length;
    await send();
    const sent = hits.slice(before).map((h) => JSON.parse(h.body) as Record<string, unknown>);
    expect(sent.find((p) => p.event === 'release')).toMatchObject({ action: 'published', release: { tagName: 'v1.0.0', name: 'Birinci', body: 'Notlar' } });
    expect(sent.find((p) => p.event === 'pull_request' && p.action === 'merged')).toMatchObject({ pullRequest: { number: pr.number, state: 'merged' } });
    main = gitSync(gitDir, ['rev-parse', 'refs/heads/main']).trim();
  });

  it('V8: an external status can be a required check and unblocks the merge', async () => {
    commitFiles(gitDir, [{ path: 'README.md', content: '# hooks\n' }, { path: 'h.txt', content: 'h\n' }], { branch: 'checked', parent: main });
    await o.post(`/api/v1/repos/${fullName}/branch-protections`, { pattern: 'main', requirePullRequest: false, requiredApprovals: 0, requiredStatusChecks: ['jenkins/test'] }).expect(201);
    const pr = (await o.post(`/api/v1/repos/${fullName}/pulls`, { title: 'Kontrollü', source: 'checked', target: 'main' }).expect(201)).body;
    const blocked = await o.post(`/api/v1/repos/${fullName}/pulls/${pr.number}/merge`, { method: 'merge', expectedHeadOid: pr.headOid }).expect(409);
    expect(blocked.body).toMatchObject({ message: 'merge_blocked', requirements: { missingChecks: ['jenkins/test'] } });
    await o.post(commitStatusWritePath(fullName, pr.headOid), { state: 'success', context: 'jenkins/test' }).expect(201);
    await o.post(`/api/v1/repos/${fullName}/pulls/${pr.number}/merge`, { method: 'merge', expectedHeadOid: pr.headOid }).expect(200);
    main = gitSync(gitDir, ['rev-parse', 'refs/heads/main']).trim();
  });

  it('two senders at once never send the same delivery twice', async () => {
    await send(); // drain what the earlier tests left
    await o.post(`${hooks()}/${hookId}/test`).expect(202);
    await o.post(`${hooks()}/${hookId}/test`).expect(202);
    await o.post(`${hooks()}/${hookId}/test`).expect(202);
    const other = new WebhookSenderJobs(
      t.app.get(PrismaService),
      t.app.get(WebhookTargetsService),
      t.app.get(WebhookPayloadRenderer),
      t.app.get(SchedulerRegistry),
      t.clock,
      t.app.get(APP_CONFIG),
      t.app.get(WEBHOOK_HTTP_OPTIONS),
    );
    const before = hits.length;
    const [a, b] = await Promise.all([send(), other.sendNow()]);
    // Each of the three was taken by exactly one sender (an attempt that timed out under load counts as retrying).
    const total = (r: { succeeded: number; retrying: number; failed: number }) => r.succeeded + r.retrying + r.failed;
    expect(total(a) + total(b)).toBe(3);
    const ids = hits.slice(before).map((h) => h.headers['x-tayyar-delivery']);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('cleanup removes events older than 30 days with their deliveries, unless one is still pending', async () => {
    const days = (n: number) => new Date(Date.now() - n * 86_400_000);
    const make = async (createdAt: Date, status: string) => {
      const e = await t.prisma.webhookEvent.create({ data: { repositoryId, event: 'push', action: 'updated', data: {}, createdAt } });
      await t.prisma.webhookDelivery.create({ data: { webhookId: hookId, eventId: e.id, status, nextAttemptAt: new Date(Date.now() + 86_400_000), createdAt } });
      return e.id;
    };
    const oldDone = await make(days(31), 'SUCCEEDED');
    const oldFailed = await make(days(40), 'FAILED');
    const oldPending = await make(days(31), 'PENDING');
    const recent = await make(days(29), 'SUCCEEDED');
    const result = await t.app.get(CleanupJobs).cleanupWebhookEvents();
    expect(result).toMatchObject({ job: 'webhook_events', ran: true });
    const left = (await t.prisma.webhookEvent.findMany({ where: { id: { in: [oldDone, oldFailed, oldPending, recent] } } })).map((e) => e.id).sort();
    expect(left).toEqual([oldPending, recent].sort());
    expect(await t.prisma.webhookDelivery.count({ where: { eventId: { in: [oldDone, oldFailed] } } })).toBe(0);
    await t.prisma.webhookDelivery.updateMany({ where: { eventId: oldPending }, data: { status: 'SKIPPED' } });
  });

  it('V9: changes are audited, deletion removes the deliveries', async () => {
    await o.post(`${hooks()}/${hookId}/secret`).expect(200);
    await o.post(`${hooks()}/${hookId}/test`).expect(202);
    const actions = (await t.prisma.auditLog.findMany({ where: { targetId: hookId }, orderBy: { seq: 'asc' } })).map((a) => a.action);
    expect(actions).toEqual(expect.arrayContaining(['webhook.created', 'webhook.updated', 'webhook.secret_regenerated']));
    await o.delete(`${hooks()}/${hookId}`).expect(204);
    expect(await t.prisma.webhookDelivery.count({ where: { webhookId: hookId } })).toBe(0);
    const deleted = await t.prisma.auditLog.findFirstOrThrow({ where: { action: 'webhook.deleted', targetId: hookId } });
    expect(JSON.stringify(deleted.metadata)).not.toMatch(/TOPSECRETPATH|QUERYTOKEN/);
  });
});
