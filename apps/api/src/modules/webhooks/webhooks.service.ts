import { BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import {
  WEBHOOK_PENDING_MAX,
  WEBHOOKS_MAX,
  type CreateWebhookRequest,
  type UpdateWebhookRequest,
  type Webhook,
  type WebhookDelivery,
  type WebhookDeliveryDetail,
  type WebhookDeliveryList,
  type WebhookDeliveryStatus,
  type WebhookEventName,
  type WebhookWithSecret,
} from '@tayyar/shared';
import { randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { CLOCK, type Clock } from '../../core/clock/clock.js';
import { APP_CONFIG } from '../../core/config/config.module.js';
import type { AppConfig } from '../../core/config/env.js';
import type { ClientContext } from '../../core/http/client-context.js';
import { PrismaService, type Db } from '../../core/prisma/prisma.service.js';
import { AuditService, type AuditActor } from '../audit/audit.service.js';
import type { ResourceGrant } from '../rbac/permission.guard.js';
import type { ResolvedRepository } from '../repositories/repository.resolver.js';
import { systemResolver } from './safe-http.js';
import { normalizeHost, policyAllowsAnything } from './target-policy.js';
import { WebhookEmitter } from './webhook-emitter.js';
import { encryptWebhookSecret, generateWebhookSecret } from './webhook-secret.js';
import { targetVerdict, WEBHOOK_HTTP_OPTIONS, type WebhookHttpOptions } from './webhook-sender.jobs.js';
import { WebhookTargetsService } from './webhook-targets.service.js';

type Grant = ResourceGrant<ResolvedRepository>;
type Actor = AuditActor & { id: string };

const DELIVERY_PAGE = 30;

/** Scheme and host only: the path and query of a webhook URL may carry a token (ADR-087 §12). */
export function auditUrl(url: string): string {
  const u = new URL(url);
  return `${u.protocol}//${u.host}`;
}

/**
 * Repository webhooks (ADR-087 §1–2, §9–10): maintainers manage them; the
 * secret is shown once; deliveries can be inspected and sent again.
 */
@Injectable()
export class WebhooksService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly targets: WebhookTargetsService,
    private readonly emitter: WebhookEmitter,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(WEBHOOK_HTTP_OPTIONS) private readonly http: WebhookHttpOptions,
  ) {}

  async list(grant: Grant): Promise<Webhook[]> {
    const rows = await this.prisma.webhook.findMany({ where: { repositoryId: grant.resource.repository.id }, orderBy: { createdAt: 'asc' } });
    return Promise.all(rows.map((r) => this.toWebhook(r)));
  }

  async get(grant: Grant, id: string): Promise<Webhook> {
    return this.toWebhook(await this.find(this.prisma, grant, id));
  }

  async create(grant: Grant, actor: Actor, input: CreateWebhookRequest, client: ClientContext): Promise<WebhookWithSecret> {
    const repo = grant.resource.repository;
    await this.assertTargetAllowed(input.url);
    const secret = generateWebhookSecret();
    const id = randomUUID();
    const row = await this.prisma.$transaction(async (tx) => {
      await this.lock(tx, repo.id);
      if ((await tx.webhook.count({ where: { repositoryId: repo.id } })) >= WEBHOOKS_MAX) throw new ConflictException('too_many_webhooks');
      const created = await tx.webhook.create({
        data: { id, repositoryId: repo.id, url: input.url, events: input.events, active: input.active, createdById: actor.id, ...encryptWebhookSecret(this.config, id, secret) },
      });
      await this.audit.record(tx, {
        action: 'webhook.created',
        actor,
        target: { type: 'webhook', id },
        repositoryId: repo.id,
        client,
        metadata: { url: auditUrl(input.url), events: input.events, active: input.active },
      });
      if (input.active) await this.emitter.ping(tx, created, actor.id);
      return created;
    });
    return { webhook: await this.toWebhook(row), secret };
  }

  async update(grant: Grant, actor: Actor, id: string, input: UpdateWebhookRequest, client: ClientContext): Promise<Webhook> {
    if (input.url !== undefined) await this.assertTargetAllowed(input.url);
    const row = await this.prisma.$transaction(async (tx) => {
      await this.lock(tx, grant.resource.repository.id);
      const before = await this.find(tx, grant, id);
      const updated = await tx.webhook.update({ where: { id }, data: { url: input.url, events: input.events, active: input.active } });
      await this.audit.record(tx, {
        action: 'webhook.updated',
        actor,
        target: { type: 'webhook', id },
        repositoryId: before.repositoryId,
        client,
        metadata: {
          url: auditUrl(updated.url),
          ...(input.url !== undefined && auditUrl(input.url) !== auditUrl(before.url) ? { previousUrl: auditUrl(before.url) } : {}),
          ...(input.url !== undefined && input.url !== before.url ? { urlChanged: true } : {}),
          events: updated.events,
          active: updated.active,
        },
      });
      return updated;
    });
    return this.toWebhook(row);
  }

  async remove(grant: Grant, actor: Actor, id: string, client: ClientContext): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      await this.lock(tx, grant.resource.repository.id);
      const row = await this.find(tx, grant, id);
      await tx.webhook.delete({ where: { id } });
      await this.audit.record(tx, { action: 'webhook.deleted', actor, target: { type: 'webhook', id }, repositoryId: row.repositoryId, client, metadata: { url: auditUrl(row.url) } });
    });
  }

  /** A new secret, shown once; the old one stops working at once. */
  async regenerateSecret(grant: Grant, actor: Actor, id: string, client: ClientContext): Promise<WebhookWithSecret> {
    const secret = generateWebhookSecret();
    const row = await this.prisma.$transaction(async (tx) => {
      await this.lock(tx, grant.resource.repository.id);
      const before = await this.find(tx, grant, id);
      const updated = await tx.webhook.update({ where: { id }, data: encryptWebhookSecret(this.config, id, secret) });
      await this.audit.record(tx, { action: 'webhook.secret_regenerated', actor, target: { type: 'webhook', id }, repositoryId: before.repositoryId, client, metadata: { url: auditUrl(before.url) } });
      return updated;
    });
    return { webhook: await this.toWebhook(row), secret };
  }

  /** "Send test": a `ping` to this webhook, whatever it subscribes to. */
  async test(grant: Grant, actor: Actor, id: string): Promise<WebhookDelivery> {
    const deliveryId = await this.prisma.$transaction(async (tx) => {
      await this.lock(tx, grant.resource.repository.id);
      const row = await this.find(tx, grant, id);
      if (!row.active) throw new ConflictException('webhook_inactive');
      return this.emitter.ping(tx, row, actor.id);
    });
    return this.delivery(grant, id, deliveryId);
  }

  async deliveries(grant: Grant, id: string, cursor: string | undefined): Promise<WebhookDeliveryList> {
    await this.find(this.prisma, grant, id);
    const rows = await this.prisma.webhookDelivery.findMany({
      where: { webhookId: id, ...(cursor ? { id: { lt: cursor } } : {}) },
      orderBy: { id: 'desc' },
      take: DELIVERY_PAGE + 1,
      include: { event: { select: { event: true, action: true } } },
    });
    const page = rows.slice(0, DELIVERY_PAGE);
    return { items: page.map(toDelivery), nextCursor: rows.length > DELIVERY_PAGE ? page.at(-1)!.id : null };
  }

  async delivery(grant: Grant, id: string, deliveryId: string): Promise<WebhookDeliveryDetail> {
    await this.find(this.prisma, grant, id);
    const row = await this.prisma.webhookDelivery.findFirst({ where: { id: deliveryId, webhookId: id }, include: { event: { select: { event: true, action: true, body: true } } } });
    if (!row) throw new NotFoundException('not_found');
    return {
      ...toDelivery(row),
      requestHeaders: (row.requestHeaders as Record<string, string> | null) ?? null,
      requestBody: row.event.body ? Buffer.from(row.event.body).toString('utf8') : null,
      responseHeaders: (row.responseHeaders as Record<string, string> | null) ?? null,
      responseBody: row.responseBody,
    };
  }

  /** The same event again, as a new delivery: new id, new timestamp and signature (§10). */
  async redeliver(grant: Grant, actor: Actor, id: string, deliveryId: string, client: ClientContext): Promise<WebhookDelivery> {
    const created = await this.prisma.$transaction(async (tx) => {
      await this.lock(tx, grant.resource.repository.id);
      const hook = await this.find(tx, grant, id);
      if (!hook.active) throw new ConflictException('webhook_inactive');
      const original = await tx.webhookDelivery.findFirst({ where: { id: deliveryId, webhookId: id } });
      if (!original) throw new NotFoundException('not_found');
      const pending = await tx.webhookDelivery.count({ where: { webhookId: id, status: 'PENDING' } });
      if (pending >= WEBHOOK_PENDING_MAX) throw new ConflictException('webhook_queue_full');
      const row = await tx.webhookDelivery.create({ data: { webhookId: id, eventId: original.eventId, redeliveryOfId: original.id }, include: { event: { select: { event: true, action: true } } } });
      await this.audit.record(tx, {
        action: 'webhook.redelivered',
        actor,
        target: { type: 'webhook', id },
        repositoryId: hook.repositoryId,
        client,
        metadata: { url: auditUrl(hook.url), deliveryId: original.id },
      });
      return row;
    });
    return toDelivery(created);
  }

  /**
   * The URL must be allowed now (§3). A host named in an entry is enough on its
   * own (it may only resolve on the internal network at send time); otherwise
   * the name is resolved and every address checked. Sending checks again.
   */
  private async assertTargetAllowed(raw: string): Promise<void> {
    const policy = await this.targets.policy();
    if (!policyAllowsAnything(policy)) throw new ConflictException('webhooks_disabled');
    const url = new URL(raw);
    const literal = url.hostname.startsWith('[') ? url.hostname.slice(1, -1) : url.hostname;
    let addresses: string[];
    if (isIP(literal) !== 0) addresses = [literal];
    else {
      const host = normalizeHost(literal);
      if (!host) throw new BadRequestException('webhook_url_invalid');
      const named = policy.entries.find((e) => (e.kind === 'host' && e.value === host) || (e.kind === 'suffix' && host.endsWith(`.${e.value}`)));
      if (named) {
        if (url.protocol === 'http:' && !named.allowHttp) throw new BadRequestException('http_not_allowed');
        return;
      }
      try {
        addresses = (await (this.http.resolver ?? systemResolver)(host)).map((a) => a.address);
      } catch {
        throw new BadRequestException('webhook_url_unresolvable');
      }
      if (addresses.length === 0) throw new BadRequestException('webhook_url_unresolvable');
    }
    for (const address of addresses) {
      const verdict = targetVerdict(this.http, url, address, policy);
      if (!verdict.ok) throw new BadRequestException(verdict.reason);
    }
  }

  /** Row lock on the repository: serialises the limit and catches an archive meanwhile (§2). */
  private async lock(tx: Db, repositoryId: string): Promise<void> {
    const [row] = await tx.$queryRaw<{ is_archived: boolean }[]>`
      SELECT is_archived FROM repositories WHERE id = ${repositoryId}::uuid AND deleted_at IS NULL FOR UPDATE`;
    if (!row) throw new NotFoundException('not_found');
    if (row.is_archived) throw new ForbiddenException('repository_archived');
  }

  private async find(db: Db, grant: Grant, id: string) {
    const row = await db.webhook.findFirst({ where: { id, repositoryId: grant.resource.repository.id } });
    if (!row) throw new NotFoundException('not_found');
    return row;
  }

  private async toWebhook(row: { id: string; url: string; events: string[]; active: boolean; createdAt: Date; updatedAt: Date }): Promise<Webhook> {
    const [last, pending] = await Promise.all([
      this.prisma.webhookDelivery.findFirst({
        where: { webhookId: row.id, status: { in: ['SUCCEEDED', 'FAILED'] } },
        orderBy: { finishedAt: 'desc' },
        select: { status: true, responseStatus: true, finishedAt: true },
      }),
      this.prisma.webhookDelivery.count({ where: { webhookId: row.id, status: 'PENDING' } }),
    ]);
    return {
      id: row.id,
      url: row.url,
      events: row.events as WebhookEventName[],
      active: row.active,
      secretSet: true,
      lastDelivery: last ? { status: last.status as WebhookDeliveryStatus, responseStatus: last.responseStatus, at: (last.finishedAt ?? this.clock.now()).toISOString() } : null,
      failing: pending >= WEBHOOK_PENDING_MAX || last?.status === 'FAILED',
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  }
}

function toDelivery(row: {
  id: string;
  status: string;
  attempts: number;
  responseStatus: number | null;
  durationMs: number | null;
  errorCode: string | null;
  redeliveryOfId: string | null;
  createdAt: Date;
  finishedAt: Date | null;
  nextAttemptAt: Date;
  event: { event: string; action: string | null };
}): WebhookDelivery {
  return {
    id: row.id,
    event: row.event.event as WebhookEventName,
    action: row.event.action,
    status: row.status as WebhookDeliveryStatus,
    attempts: row.attempts,
    responseStatus: row.responseStatus,
    durationMs: row.durationMs,
    errorCode: row.errorCode,
    redeliveryOf: row.redeliveryOfId,
    createdAt: row.createdAt.toISOString(),
    finishedAt: row.finishedAt?.toISOString() ?? null,
    nextAttemptAt: row.status === 'PENDING' ? row.nextAttemptAt.toISOString() : null,
  };
}
