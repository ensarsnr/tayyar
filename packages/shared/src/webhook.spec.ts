import { describe, expect, it } from 'vitest';
import { CreateCommitStatusRequestSchema, CreateWebhookRequestSchema, isReservedStatusContext, SUBSCRIBABLE_EVENTS, UpdateWebhookRequestSchema, WebhookUrlSchema } from './webhook.js';

describe('webhook requests', () => {
  it('defaults to push only and active', () => {
    expect(CreateWebhookRequestSchema.parse({ url: 'https://hooks.example.com/x' })).toEqual({ url: 'https://hooks.example.com/x', events: ['push'], active: true });
  });

  it('accepts http(s) URLs without user info only', () => {
    for (const ok of ['https://a.example/x?token=1', 'http://10.0.0.1:8080/hook', 'https://[2001:db8::1]/']) expect(WebhookUrlSchema.safeParse(ok).success).toBe(true);
    for (const bad of ['ftp://a.example/', 'https://user:pw@a.example/', 'javascript:alert(1)', 'a.example/x', `https://a.example/${'x'.repeat(2048)}`]) {
      expect(WebhookUrlSchema.safeParse(bad).success).toBe(false);
    }
  });

  it('refuses ping, unknown and duplicate events, and empty updates', () => {
    expect(SUBSCRIBABLE_EVENTS).not.toContain('ping');
    expect(CreateWebhookRequestSchema.safeParse({ url: 'https://a.example/', events: ['ping'] }).success).toBe(false);
    expect(CreateWebhookRequestSchema.safeParse({ url: 'https://a.example/', events: ['deploy'] }).success).toBe(false);
    expect(CreateWebhookRequestSchema.safeParse({ url: 'https://a.example/', events: ['push', 'push'] }).success).toBe(false);
    expect(CreateWebhookRequestSchema.safeParse({ url: 'https://a.example/', events: [] }).success).toBe(false);
    expect(UpdateWebhookRequestSchema.safeParse({}).success).toBe(false);
    expect(UpdateWebhookRequestSchema.safeParse({ active: false }).success).toBe(true);
  });
});

describe('external commit statuses', () => {
  it('reserves ci and ci/… case-insensitively, nothing else', () => {
    for (const c of ['ci', 'ci/build', 'CI/test', ' ci/x ', 'Ci']) expect(isReservedStatusContext(c)).toBe(true);
    for (const c of ['cix', 'jenkins/ci', 'circleci', 'c i', 'deploy']) expect(isReservedStatusContext(c)).toBe(false);
  });

  it('validates the request like the commit_statuses table does', () => {
    expect(CreateCommitStatusRequestSchema.parse({ state: 'success', context: 'jenkins/build' })).toEqual({ state: 'success', context: 'jenkins/build', description: '', targetUrl: null });
    expect(CreateCommitStatusRequestSchema.safeParse({ state: 'ok', context: 'x' }).success).toBe(false);
    expect(CreateCommitStatusRequestSchema.safeParse({ state: 'success', context: '' }).success).toBe(false);
    expect(CreateCommitStatusRequestSchema.safeParse({ state: 'success', context: 'a\nb' }).success).toBe(false);
    expect(CreateCommitStatusRequestSchema.safeParse({ state: 'success', context: 'x'.repeat(101) }).success).toBe(false);
    expect(CreateCommitStatusRequestSchema.safeParse({ state: 'success', context: 'x', description: 'd'.repeat(141) }).success).toBe(false);
    expect(CreateCommitStatusRequestSchema.safeParse({ state: 'success', context: 'x', targetUrl: 'javascript:alert(1)' }).success).toBe(false);
    expect(CreateCommitStatusRequestSchema.safeParse({ state: 'success', context: 'x', targetUrl: 'https://ci.example/1' }).success).toBe(true);
  });
});
