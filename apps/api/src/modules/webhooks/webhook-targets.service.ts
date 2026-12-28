import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import type { CreateWebhookTargetRequest, WebhookSettings, WebhookTarget } from '@tayyar/shared';
import type { ClientContext } from '../../core/http/client-context.js';
import { PrismaService, type Db } from '../../core/prisma/prisma.service.js';
import { Prisma } from '../../generated/prisma/client.js';
import { AuditService, type AuditActor } from '../audit/audit.service.js';
import { ownSubnets, parseTargetPattern, type Subnet, type TargetEntry, type TargetPolicy } from './target-policy.js';

/**
 * The administrator's decision about where webhooks may go (ADR-087 §3): the
 * public-targets switch and the list of internal targets. Read fresh for
 * every save and every send pass: a change takes effect at once.
 */
@Injectable()
export class WebhookTargetsService {
  /** Interface subnets do not change while the process runs. */
  private readonly own: Subnet[] = ownSubnets();

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  async policy(db: Db = this.prisma): Promise<TargetPolicy> {
    const [settings, targets] = await Promise.all([db.webhookSettings.findUnique({ where: { id: 1 } }), db.webhookAllowedTarget.findMany({ orderBy: { pattern: 'asc' } })]);
    return {
      allowPublic: settings?.allowPublic ?? false,
      entries: targets.map((t) => ({ kind: t.kind as TargetEntry['kind'], value: t.pattern, allowHttp: t.allowHttp })),
      ownSubnets: this.own,
    };
  }

  async settings(): Promise<WebhookSettings> {
    const [settings, targets, webhookCount] = await Promise.all([
      this.prisma.webhookSettings.findUnique({ where: { id: 1 } }),
      this.prisma.webhookAllowedTarget.findMany({ orderBy: { pattern: 'asc' } }),
      this.prisma.webhook.count(),
    ]);
    return { allowPublic: settings?.allowPublic ?? false, targets: targets.map(toTarget), webhookCount };
  }

  async setAllowPublic(allowPublic: boolean, actor: AuditActor & { id: string }, client: ClientContext): Promise<WebhookSettings> {
    await this.prisma.$transaction(async (tx) => {
      await tx.webhookSettings.upsert({ where: { id: 1 }, create: { id: 1, allowPublic, updatedById: actor.id }, update: { allowPublic, updatedById: actor.id } });
      await this.audit.record(tx, { action: 'admin.webhook_targets.updated', actor, client, metadata: { change: 'allow_public', allowPublic } });
    });
    return this.settings();
  }

  async addTarget(input: CreateWebhookTargetRequest, actor: AuditActor & { id: string }, client: ClientContext): Promise<WebhookTarget> {
    const parsed = parseTargetPattern(input.pattern);
    if (!parsed) throw new BadRequestException('webhook_target_invalid');
    try {
      return await this.prisma.$transaction(async (tx) => {
        const row = await tx.webhookAllowedTarget.create({ data: { pattern: parsed.value, kind: parsed.kind, allowHttp: input.allowHttp, note: input.note, createdById: actor.id } });
        await this.audit.record(tx, { action: 'admin.webhook_targets.updated', actor, client, metadata: { change: 'added', pattern: row.pattern, kind: row.kind, allowHttp: row.allowHttp } });
        return toTarget(row);
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') throw new ConflictException('webhook_target_exists');
      throw error;
    }
  }

  async removeTarget(id: string, actor: AuditActor & { id: string }, client: ClientContext): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      const row = await tx.webhookAllowedTarget.findUnique({ where: { id } });
      if (!row) throw new NotFoundException('not_found');
      await tx.webhookAllowedTarget.delete({ where: { id } });
      await this.audit.record(tx, { action: 'admin.webhook_targets.updated', actor, client, metadata: { change: 'removed', pattern: row.pattern, kind: row.kind } });
    });
  }
}

function toTarget(row: { id: string; pattern: string; kind: string; allowHttp: boolean; note: string; createdAt: Date }): WebhookTarget {
  return { id: row.id, pattern: row.kind === 'suffix' ? `*.${row.pattern}` : row.pattern, kind: row.kind as WebhookTarget['kind'], allowHttp: row.allowHttp, note: row.note, createdAt: row.createdAt.toISOString() };
}
