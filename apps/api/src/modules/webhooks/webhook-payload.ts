import { createHmac } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { WEBHOOK_BODY_MAX } from '@tayyar/shared';
import { GitReader } from '../git/git-reader.js';
import { RepoStorage } from '../git/repo-storage.js';

/** The first commits a push payload lists (§5); `totalCommits` says how many there were. */
export const PUSH_COMMITS_MAX = 20;
/** Counting stops here; a larger push reports this number. */
const PUSH_COUNT_CAP = 10_000;
/** Text fields are cut to this when a body would exceed WEBHOOK_BODY_MAX. */
const LONG_TEXT_MAX = 16 * 1024;

export const SCHEMA_VERSION = 1;

/** `sha256=<hex>` over `<timestamp>.<body>` (ADR-087 §8). */
export function signature(secret: string, timestamp: number, body: Buffer): string {
  return `sha256=${createHmac('sha256', secret).update(`${timestamp}.`).update(body).digest('hex')}`;
}

export interface EventRow {
  id: string;
  repositoryId: string;
  event: string;
  action: string | null;
  data: unknown;
  createdAt: Date;
}

type JsonObject = Record<string, unknown>;

/**
 * Turns a recorded event into the body that is sent (§7). Rendered once, on
 * the first attempt, and stored: retries and redeliveries send the same bytes.
 */
@Injectable()
export class WebhookPayloadRenderer {
  constructor(
    private readonly reader: GitReader,
    private readonly storage: RepoStorage,
  ) {}

  async render(row: EventRow): Promise<Buffer> {
    const data = { ...(row.data as JsonObject) };
    if (row.event === 'push') Object.assign(data, await this.pushCommits(row.repositoryId, data));
    const payload: JsonObject = { schemaVersion: SCHEMA_VERSION, event: row.event, action: row.action, occurredAt: row.createdAt.toISOString(), ...data };
    return fit(payload);
  }

  private async pushCommits(repositoryId: string, data: JsonObject): Promise<JsonObject> {
    const before = String(data.before);
    const after = String(data.after);
    const repoUrl = typeof (data.repository as JsonObject | undefined)?.url === 'string' ? ((data.repository as JsonObject).url as string) : '';
    const empty = { commits: [], totalCommits: 0, headCommit: null };
    if (!(await this.storage.exists(repositoryId))) return empty;
    const gitDir = this.storage.pathFor(repositoryId);
    const toCommit = (c: { oid: string; subject: string; authorName: string; authoredAt: string }) => ({
      id: c.oid,
      message: c.subject,
      // Names only: commit e-mail addresses are not sent (§7).
      author: { name: c.authorName },
      timestamp: c.authoredAt,
      url: `${repoUrl}/commit/${c.oid}`,
    });
    try {
      if (data.deleted === true) return empty;
      const [head] = await this.reader.log(gitDir, [after], { limit: 1 });
      const headCommit = head ? toCommit(head) : null;
      if (data.created === true || !/^[0-9a-f]{40,64}$/.test(before)) return { commits: [], totalCommits: 0, headCommit };
      const range = [after, `^${before}`];
      const [commits, all] = await Promise.all([this.reader.log(gitDir, range, { limit: PUSH_COMMITS_MAX }), this.reader.revList(gitDir, range, { limit: PUSH_COUNT_CAP })]);
      return { commits: commits.map(toCommit), totalCommits: all.length, headCommit };
    } catch {
      // The ref may have moved on and the objects been pruned; the ref change itself is still worth sending.
      return empty;
    }
  }
}

/** JSON within WEBHOOK_BODY_MAX: drop commits first, then cut long texts. */
export function fit(payload: JsonObject): Buffer {
  let body = Buffer.from(JSON.stringify(payload));
  if (body.length <= WEBHOOK_BODY_MAX) return body;
  const p = structuredClone(payload);
  while (Array.isArray(p.commits) && p.commits.length > 0 && body.length > WEBHOOK_BODY_MAX) {
    p.commits = p.commits.slice(0, Math.floor(p.commits.length / 2));
    p.truncated = true;
    body = Buffer.from(JSON.stringify(p));
  }
  if (body.length <= WEBHOOK_BODY_MAX) return body;
  cutTexts(p, LONG_TEXT_MAX);
  p.truncated = true;
  body = Buffer.from(JSON.stringify(p));
  if (body.length <= WEBHOOK_BODY_MAX) return body;
  cutTexts(p, 1024);
  return Buffer.from(JSON.stringify(p));
}

function cutTexts(value: unknown, max: number): void {
  if (Array.isArray(value)) {
    for (const v of value) cutTexts(v, max);
    return;
  }
  if (value === null || typeof value !== 'object') return;
  const o = value as JsonObject;
  for (const [k, v] of Object.entries(o)) {
    if (typeof v === 'string' && v.length > max) o[k] = `${v.slice(0, max)}…`;
    else cutTexts(v, max);
  }
}
