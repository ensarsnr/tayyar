import { Body, ConflictException, Controller, HttpCode, HttpStatus, Inject, Injectable, NotFoundException, Param, Post } from '@nestjs/common';
import {
  COMMIT_STATUS_CONTEXTS_PER_SHA_MAX,
  COMMIT_STATUS_HISTORY_PER_CONTEXT_MAX,
  CreateCommitStatusRequestSchema,
  isReservedStatusContext,
  type CommitStatus,
  type CreateCommitStatusRequest,
} from '@tayyar/shared';
import { CLOCK, type Clock } from '../../core/clock/clock.js';
import { PrismaService } from '../../core/prisma/prisma.service.js';
import { AllowPatWrite, CurrentAuth, type AuthContext } from '../auth/auth.decorators.js';
import { commitStatus } from '../ci/ci-dto.js';
import { GitReader } from '../git/git-reader.js';
import { RepoStorage } from '../git/repo-storage.js';
import { CurrentGrant, RequirePermission, type ResourceGrant } from '../rbac/permission.guard.js';
import { RepositoryResolver, type ResolvedRepository } from '../repositories/repository.resolver.js';
import { WebhookEmitter } from './webhook-emitter.js';

type Grant = ResourceGrant<ResolvedRepository>;

const SHA = /^([0-9a-f]{40}|[0-9a-f]{64})$/;
const STATE = { pending: 'PENDING', success: 'SUCCESS', failure: 'FAILURE', error: 'ERROR' } as const;

/**
 * External commit statuses (ADR-087 §11): an outside CI or deployment tool
 * reports on a commit. They sit next to the built-in CI's statuses and can be
 * required checks; `ci` and `ci/…` stay the built-in CI's own.
 */
@Injectable()
export class CommitStatusWriteService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly reader: GitReader,
    private readonly storage: RepoStorage,
    private readonly webhooks: WebhookEmitter,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  async write(grant: Grant, actorId: string, sha: string, input: CreateCommitStatusRequest): Promise<CommitStatus> {
    const repositoryId = grant.resource.repository.id;
    if (!SHA.test(sha)) throw new NotFoundException('commit_not_found');
    if (isReservedStatusContext(input.context)) throw new ConflictException('status_context_reserved');
    if (!(await this.storage.exists(repositoryId))) throw new NotFoundException('commit_not_found');
    const resolved = await this.reader.resolve(this.storage.pathFor(repositoryId), sha);
    if (!resolved || resolved.oid !== sha) throw new NotFoundException('commit_not_found');

    const row = await this.prisma.$transaction(async (tx) => {
      // Row lock: serialises the limits per repository and catches an archive meanwhile.
      const [repo] = await tx.$queryRaw<{ is_archived: boolean }[]>`
        SELECT is_archived FROM repositories WHERE id = ${repositoryId}::uuid AND deleted_at IS NULL FOR UPDATE`;
      if (!repo) throw new NotFoundException('not_found');
      if (repo.is_archived) throw new ConflictException('repository_archived');
      const contexts = await tx.commitStatus.findMany({ where: { repositoryId, sha }, distinct: ['context'], select: { context: true } });
      if (!contexts.some((c) => c.context === input.context) && contexts.length >= COMMIT_STATUS_CONTEXTS_PER_SHA_MAX) throw new ConflictException('too_many_status_contexts');
      const now = this.clock.now();
      const created = await tx.commitStatus.create({
        data: { repositoryId, sha, context: input.context, state: STATE[input.state], description: input.description, targetUrl: input.targetUrl, createdById: actorId, createdAt: now },
      });
      // History per context is capped: the oldest records go.
      const old = await tx.commitStatus.findMany({
        where: { repositoryId, sha, context: input.context },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: COMMIT_STATUS_HISTORY_PER_CONTEXT_MAX,
        select: { id: true },
      });
      if (old.length > 0) await tx.commitStatus.deleteMany({ where: { id: { in: old.map((o) => o.id) } } });
      await this.webhooks.status(tx, { repositoryId, actorId, sha, context: input.context, state: created.state, description: created.description, targetUrl: created.targetUrl, createdAt: now });
      return created;
    });
    return commitStatus(row);
  }
}

@Controller('v1/repos/:namespace/:repo/statuses')
export class CommitStatusWriteController {
  constructor(private readonly statuses: CommitStatusWriteService) {}

  /** A session, a token with `api:write`, or a token with only `repository:status`. */
  @Post(':sha')
  @HttpCode(HttpStatus.CREATED)
  @AllowPatWrite('repository:status')
  @RequirePermission('commit_status.write', RepositoryResolver)
  write(@CurrentGrant() grant: Grant, @CurrentAuth() auth: AuthContext, @Param('sha') sha: string, @Body({ schema: CreateCommitStatusRequestSchema }) body: CreateCommitStatusRequest): Promise<CommitStatus> {
    return this.statuses.write(grant, auth.user.id, sha, body);
  }
}
