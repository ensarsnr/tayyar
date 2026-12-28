import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger, type OnApplicationBootstrap } from '@nestjs/common';
import { SchedulerRegistry } from '@nestjs/schedule';
import { WEBHOOK_RETRY_MINUTES } from '@tayyar/shared';
import { CLOCK, type Clock } from '../../core/clock/clock.js';
import { APP_CONFIG } from '../../core/config/config.module.js';
import type { AppConfig } from '../../core/config/env.js';
import { PrismaService } from '../../core/prisma/prisma.service.js';
import { safePost, type Resolver, type SafeLimits, type SafeResponse } from './safe-http.js';
import { checkTarget, type TargetPolicy, type TargetVerdict } from './target-policy.js';
import { WebhookPayloadRenderer, signature } from './webhook-payload.js';
import { decryptWebhookSecret } from './webhook-secret.js';
import { WebhookTargetsService } from './webhook-targets.service.js';

export const SEND_INTERVAL_MS = 5_000;
export const SEND_BATCH = 20;
export const SEND_PARALLEL = 5;
/** A claimed delivery is invisible to other senders this long; a crash mid-send retries it after. */
const CLAIM_SECONDS = 120;
/** 6 attempts in all: the first and one after each retry delay (ADR-087 §10). */
export const MAX_ATTEMPTS = WEBHOOK_RETRY_MINUTES.length + 1;

export interface SendPassResult {
  succeeded: number;
  retrying: number;
  failed: number;
}

/**
 * Test seams, set only by code through dependency injection (the module
 * provides `{}`; no configuration value reaches them): a resolver for test
 * host names, shorter limits, and the loopback addresses a test receiver
 * listens on, which the target policy otherwise always refuses.
 */
export const WEBHOOK_HTTP_OPTIONS = Symbol('WEBHOOK_HTTP_OPTIONS');
export interface WebhookHttpOptions {
  resolver?: Resolver;
  limits?: Partial<SafeLimits>;
  testReceiverAddresses?: readonly string[];
}

/** The target check with the test seam applied (ADR-087 §3). */
export function targetVerdict(http: WebhookHttpOptions, url: URL, address: string, policy: TargetPolicy): TargetVerdict {
  if (http.testReceiverAddresses?.includes(address)) return { ok: true };
  return checkTarget(url, address, policy);
}

/**
 * Sends webhook deliveries (ADR-087 §10): every 5 s, at most 20 per pass and
 * 5 at once. Rows are claimed in a short statement (FOR UPDATE SKIP LOCKED)
 * and sent outside any transaction, so a slow receiver never holds a
 * database transaction, and two API instances never send the same delivery.
 */
@Injectable()
export class WebhookSenderJobs implements OnApplicationBootstrap {
  private readonly logger = new Logger('WebhookSender');
  private running = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly targets: WebhookTargetsService,
    private readonly renderer: WebhookPayloadRenderer,
    private readonly registry: SchedulerRegistry,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(WEBHOOK_HTTP_OPTIONS) private readonly http: WebhookHttpOptions,
  ) {}

  onApplicationBootstrap(): void {
    if (!this.config.SCHEDULER_ENABLED) return;
    const handle = setInterval(() => void this.sendNow(), SEND_INTERVAL_MS);
    handle.unref();
    this.registry.addInterval('webhook-sender', handle);
  }

  /** One pass over the due deliveries; never overlaps itself in this process. */
  async sendNow(): Promise<SendPassResult> {
    const result: SendPassResult = { succeeded: 0, retrying: 0, failed: 0 };
    if (this.running) return result;
    this.running = true;
    try {
      const claimed = await this.prisma.$queryRaw<{ id: string }[]>`
        UPDATE webhook_deliveries SET next_attempt_at = now() + make_interval(secs => ${CLAIM_SECONDS})
        WHERE id IN (
          SELECT id FROM webhook_deliveries
          WHERE status = 'PENDING' AND next_attempt_at <= now()
          ORDER BY next_attempt_at
          LIMIT ${SEND_BATCH}
          FOR UPDATE SKIP LOCKED)
        RETURNING id`;
      if (claimed.length === 0) return result;
      const policy = await this.targets.policy();
      const ids = claimed.map((r) => r.id);
      for (let i = 0; i < ids.length; i += SEND_PARALLEL) {
        const outcomes = await Promise.all(ids.slice(i, i + SEND_PARALLEL).map((id) => this.sendOne(id, policy)));
        for (const o of outcomes) result[o]++;
      }
      this.logger.log(`succeeded=${result.succeeded} retrying=${result.retrying} failed=${result.failed}`);
      return result;
    } catch (error) {
      // Never the message: it may quote a URL with a token in it.
      this.logger.error(`webhook pass failed: ${(error as Error).name}`);
      return result;
    } finally {
      this.running = false;
    }
  }

  private async sendOne(id: string, policy: TargetPolicy): Promise<keyof SendPassResult> {
    const row = await this.prisma.webhookDelivery.findUnique({
      where: { id },
      include: { webhook: true, event: true },
    });
    if (!row || row.status !== 'PENDING') return 'failed';
    const attempts = row.attempts + 1;
    if (!row.webhook.active) return this.finish(id, attempts, 'SKIPPED', { error: 'webhook_inactive' });

    let body: Buffer;
    let secret: string;
    try {
      body = row.event.body ? Buffer.from(row.event.body) : await this.renderOnce(row.event);
      secret = decryptWebhookSecret(this.config, row.webhook);
    } catch {
      return this.finish(id, attempts, 'FAILED', { error: 'render_failed' });
    }

    const timestamp = Math.floor(this.clock.now().getTime() / 1000);
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      // The payload schema version, not the server version: no fingerprint of the installation.
      'user-agent': 'Tayyar-Hookshot/1',
      'x-tayyar-event': row.event.event,
      'x-tayyar-delivery': row.id,
      'x-tayyar-hook': row.webhook.id,
      'x-tayyar-timestamp': String(timestamp),
      'x-tayyar-signature-256': signature(secret, timestamp, body),
    };
    const url = new URL(row.webhook.url);
    const response = await safePost({ url, headers, body }, (address) => targetVerdict(this.http, url, address, policy), { resolver: this.http.resolver, limits: this.http.limits });
    const ok = response.ok && response.status >= 200 && response.status < 300;
    if (ok) return this.finish(id, attempts, 'SUCCEEDED', { headers, response });
    if (attempts >= MAX_ATTEMPTS) return this.finish(id, attempts, 'FAILED', { headers, response });
    return this.retry(id, attempts, headers, response);
  }

  /** Renders the body once per event; a concurrent render of the same event keeps the first. */
  private async renderOnce(event: { id: string; repositoryId: string; event: string; action: string | null; data: unknown; createdAt: Date }): Promise<Buffer> {
    const body = await this.renderer.render(event);
    await this.prisma.webhookEvent.updateMany({ where: { id: event.id, body: null }, data: { body: new Uint8Array(body), renderedAt: this.clock.now() } });
    const stored = await this.prisma.webhookEvent.findUniqueOrThrow({ where: { id: event.id }, select: { body: true } });
    return Buffer.from(stored.body!);
  }

  private responseFields(response?: SafeResponse) {
    if (!response) return {};
    if (!response.ok) return { errorCode: response.error, durationMs: response.durationMs, responseStatus: null, responseHeaders: undefined, responseBody: null };
    const success = response.status >= 200 && response.status < 300;
    return {
      errorCode: success ? null : response.status >= 300 && response.status < 400 ? 'redirect_not_followed' : 'http_status',
      durationMs: response.durationMs,
      responseStatus: response.status,
      responseHeaders: response.headers,
      responseBody: truncateUtf8(response.body, 4096),
    };
  }

  private async finish(
    id: string,
    attempts: number,
    status: 'SUCCEEDED' | 'FAILED' | 'SKIPPED',
    input: { headers?: Record<string, string>; response?: SafeResponse; error?: string },
  ): Promise<keyof SendPassResult> {
    await this.prisma.webhookDelivery.update({
      where: { id },
      data: {
        status,
        attempts: Math.min(attempts, MAX_ATTEMPTS),
        finishedAt: this.clock.now(),
        requestHeaders: input.headers,
        ...this.responseFields(input.response),
        ...(input.error ? { errorCode: input.error } : {}),
      },
    });
    return status === 'SUCCEEDED' ? 'succeeded' : 'failed';
  }

  private async retry(id: string, attempts: number, headers: Record<string, string>, response: SafeResponse): Promise<keyof SendPassResult> {
    const delay = WEBHOOK_RETRY_MINUTES[attempts - 1]!;
    await this.prisma.webhookDelivery.update({
      where: { id },
      data: { attempts, nextAttemptAt: new Date(this.clock.now().getTime() + delay * 60_000), requestHeaders: headers, ...this.responseFields(response) },
    });
    return 'retrying';
  }
}

/** At most `max` bytes of UTF-8, never cutting a character in half. */
export function truncateUtf8(text: string, max: number): string {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= max) return text;
  let end = max;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end--;
  return buf.subarray(0, end).toString('utf8');
}

/** A delivery id for redeliveries made outside the emitter. */
export const newDeliveryId = (): string => randomUUID();
