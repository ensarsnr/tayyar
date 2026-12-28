import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { WEBHOOK_BODY_MAX } from '@tayyar/shared';
import { fit, signature } from './webhook-payload.js';

describe('webhook payload', () => {
  it('signs timestamp and body together', () => {
    const body = Buffer.from('{"a":1}');
    const expected = `sha256=${createHmac('sha256', 's3cret').update('1700000000.{"a":1}').digest('hex')}`;
    expect(signature('s3cret', 1_700_000_000, body)).toBe(expected);
    expect(signature('s3cret', 1_700_000_001, body)).not.toBe(expected);
  });

  it('keeps small payloads as they are', () => {
    const p = { event: 'push', commits: [{ id: 'a' }] };
    expect(fit(p).toString()).toBe(JSON.stringify(p));
  });

  it('drops commits first, then cuts long texts, and says so', () => {
    const commits = Array.from({ length: 20 }, (_, i) => ({ id: String(i), message: 'm'.repeat(20_000) }));
    const big = fit({ event: 'push', commits });
    expect(big.length).toBeLessThanOrEqual(WEBHOOK_BODY_MAX);
    const parsed = JSON.parse(big.toString()) as { commits: unknown[]; truncated: boolean };
    expect(parsed.truncated).toBe(true);
    expect(parsed.commits.length).toBeGreaterThan(0);
    expect(parsed.commits.length).toBeLessThan(20);

    const text = fit({ event: 'issues', issue: { body: 'ü'.repeat(300_000) } });
    expect(text.length).toBeLessThanOrEqual(WEBHOOK_BODY_MAX);
    expect(JSON.parse(text.toString())).toMatchObject({ truncated: true });
  });
});
