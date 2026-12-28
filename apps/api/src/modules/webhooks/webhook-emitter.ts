import { Inject, Injectable } from '@nestjs/common';
import { WEBHOOK_PENDING_MAX, type WebhookEventName } from '@tayyar/shared';
import { APP_CONFIG } from '../../core/config/config.module.js';
import type { AppConfig } from '../../core/config/env.js';
import type { Db } from '../../core/prisma/prisma.service.js';
import type { Prisma } from '../../generated/prisma/client.js';

/**
 * Records what happened in a repository for its webhooks (ADR-087 §6).
 *
 * Called next to the notification calls, inside the business transaction:
 * the event is written only if the change commits, and a rolled-back change
 * leaves nothing behind. When no active webhook of the repository subscribes
 * to the event, the only cost is one indexed query; nothing is built or
 * written. The final body is rendered later by the sender (§7), so nothing
 * here runs git.
 *
 * The data written here is what a receiver may see: no email addresses,
 * tokens or secrets.
 */

type Json = Prisma.InputJsonObject;

export interface UserRef {
  id: string;
  username: string;
  displayName: string;
  url: string;
}

const userSelect = { id: true, username: true, displayName: true } as const;

@Injectable()
export class WebhookEmitter {
  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {}

  private get origin(): string {
    return this.config.APP_ORIGINS[0]!;
  }

  private user(u: { id: string; username: string; displayName: string } | null): (UserRef & Json) | null {
    return u ? { id: u.id, username: u.username, displayName: u.displayName, url: `${this.origin}/${u.username}` } : null;
  }

  /**
   * Writes the event and one delivery per subscribed active webhook. `build`
   * runs only when at least one webhook wants the event.
   */
  async emit(
    tx: Db,
    input: { repositoryId: string; event: Exclude<WebhookEventName, 'ping'>; action: string | null; actorId: string | null; build: (repo: RepoRef) => Promise<Json> | Json },
  ): Promise<void> {
    const hooks = await tx.$queryRaw<{ id: string; pending: bigint }[]>`
      SELECT w.id,
             (SELECT count(*) FROM webhook_deliveries d WHERE d.webhook_id = w.id AND d.status = 'PENDING') AS pending
      FROM webhooks w
      JOIN repositories r ON r.id = w.repository_id
      WHERE w.repository_id = ${input.repositoryId}::uuid
        AND w.active
        AND ${input.event} = ANY (w.events)
        AND NOT r.is_archived
        AND r.deleted_at IS NULL`;
    if (hooks.length === 0) return;
    await this.write(tx, input.repositoryId, input.event, input.action, input.actorId, input.build, hooks);
  }

  /** `ping`: to one webhook, on creation and by "send test", whatever it subscribes to. */
  async ping(tx: Db, webhook: { id: string; repositoryId: string; events: string[] }, actorId: string | null): Promise<string> {
    const [delivery] = await this.write(tx, webhook.repositoryId, 'ping', null, actorId, () => ({ hook: { id: webhook.id, events: webhook.events }, zen: 'Tayyar webhook test' }), [
      { id: webhook.id, pending: 0n },
    ]);
    return delivery!;
  }

  private async write(
    tx: Db,
    repositoryId: string,
    event: WebhookEventName,
    action: string | null,
    actorId: string | null,
    build: (repo: RepoRef) => Promise<Json> | Json,
    hooks: { id: string; pending: bigint }[],
  ): Promise<string[]> {
    const repo = await this.repository(tx, repositoryId);
    const sender = actorId ? this.user(await tx.user.findUnique({ where: { id: actorId }, select: userSelect })) : null;
    const specific = await build(repo);
    const data: Json = { repository: repo, sender, ...specific };
    const created = await tx.webhookEvent.create({ data: { repositoryId, event, action, actorId, data }, select: { id: true } });
    const now = new Date();
    const deliveries = hooks.map((h) => {
      const skipped = h.pending >= BigInt(WEBHOOK_PENDING_MAX);
      return { webhookId: h.id, eventId: created.id, status: skipped ? 'SKIPPED' : 'PENDING', finishedAt: skipped ? now : null };
    });
    const rows = await tx.webhookDelivery.createManyAndReturn({ data: deliveries, select: { id: true } });
    return rows.map((r) => r.id);
  }

  private async repository(tx: Db, id: string): Promise<RepoRef> {
    const r = await tx.repository.findUniqueOrThrow({ where: { id }, select: { id: true, slug: true, defaultBranch: true, namespace: { select: { path: true } } } });
    const fullName = `${r.namespace.path}/${r.slug}`;
    return { id: r.id, fullName, defaultBranch: r.defaultBranch, url: `${this.origin}/${fullName}` };
  }

  // ---------- one helper per event, so callers stay one line ----------

  /** A ref changed (§5): branches and tags; web edits, merges and releases included. */
  async push(tx: Db, input: { repositoryId: string; actorId: string | null; ref: string; before: string; after: string; forced?: boolean }): Promise<void> {
    const zero = /^0+$/;
    const created = zero.test(input.before);
    const deleted = zero.test(input.after);
    await this.emit(tx, {
      repositoryId: input.repositoryId,
      event: 'push',
      action: created ? 'created' : deleted ? 'deleted' : input.forced ? 'forced' : 'updated',
      actorId: input.actorId,
      build: () => ({ ref: input.ref, before: input.before, after: input.after, created, deleted, forced: input.forced ?? false }),
    });
  }

  async pullRequest(tx: Db, input: { pullRequestId: string; action: PullRequestAction; actorId: string | null }): Promise<void> {
    const pr = await tx.pullRequest.findUniqueOrThrow({ where: { id: input.pullRequestId }, select: { repositoryId: true } });
    await this.emit(tx, {
      repositoryId: pr.repositoryId,
      event: 'pull_request',
      action: input.action,
      actorId: input.actorId,
      build: async (repo) => ({ pullRequest: await this.pullRequestData(tx, input.pullRequestId, repo) }),
    });
  }

  async review(tx: Db, input: { reviewId: string; action: 'submitted' | 'dismissed'; actorId: string | null }): Promise<void> {
    const review = await tx.review.findUniqueOrThrow({
      where: { id: input.reviewId },
      select: { id: true, state: true, body: true, commitSha: true, submittedAt: true, dismissedAt: true, dismissReason: true, pullRequestId: true, reviewer: { select: userSelect }, pullRequest: { select: { repositoryId: true } } },
    });
    await this.emit(tx, {
      repositoryId: review.pullRequest.repositoryId,
      event: 'pull_request_review',
      action: input.action,
      actorId: input.actorId,
      build: async (repo) => ({
        review: {
          id: review.id,
          state: review.state.toLowerCase(),
          body: review.body,
          commitSha: review.commitSha,
          author: this.user(review.reviewer),
          submittedAt: review.submittedAt.toISOString(),
          dismissedAt: review.dismissedAt?.toISOString() ?? null,
          dismissReason: review.dismissReason,
        },
        pullRequest: await this.pullRequestData(tx, review.pullRequestId, repo),
      }),
    });
  }

  async issue(tx: Db, input: { issueId: string; action: IssueAction; actorId: string | null; label?: string; assignee?: string }): Promise<void> {
    const issue = await tx.issue.findUniqueOrThrow({ where: { id: input.issueId }, select: { repositoryId: true } });
    await this.emit(tx, {
      repositoryId: issue.repositoryId,
      event: 'issues',
      action: input.action,
      actorId: input.actorId,
      build: async (repo) => ({
        issue: await this.issueData(tx, input.issueId, repo),
        ...(input.label === undefined ? {} : { label: input.label }),
        ...(input.assignee === undefined ? {} : { assignee: input.assignee }),
      }),
    });
  }

  async issueComment(tx: Db, input: { commentId: string; action: CommentAction; actorId: string | null }): Promise<void> {
    const c = await tx.issueComment.findUniqueOrThrow({
      where: { id: input.commentId },
      select: { id: true, body: true, createdAt: true, editedAt: true, deletedAt: true, author: { select: userSelect }, issue: { select: { id: true, repositoryId: true, number: true } } },
    });
    await this.emit(tx, {
      repositoryId: c.issue.repositoryId,
      event: 'comment',
      action: input.action,
      actorId: input.actorId,
      build: async (repo) => ({
        comment: this.commentData(c, `${repo.url}/issues/${c.issue.number}#comment-${c.id}`),
        issue: await this.issueData(tx, c.issue.id, repo),
      }),
    });
  }

  async pullRequestComment(tx: Db, input: { commentId: string; action: CommentAction; actorId: string | null }): Promise<void> {
    const c = await tx.prComment.findUniqueOrThrow({
      where: { id: input.commentId },
      select: { id: true, body: true, createdAt: true, editedAt: true, deletedAt: true, author: { select: userSelect }, pullRequest: { select: { id: true, repositoryId: true, number: true } } },
    });
    await this.emit(tx, {
      repositoryId: c.pullRequest.repositoryId,
      event: 'comment',
      action: input.action,
      actorId: input.actorId,
      build: async (repo) => ({
        comment: this.commentData(c, `${repo.url}/pull/${c.pullRequest.number}#comment-${c.id}`),
        pullRequest: await this.pullRequestData(tx, c.pullRequest.id, repo),
      }),
    });
  }

  /** Call before a release row is deleted, so the payload can still describe it. */
  async release(tx: Db, input: { releaseId: string; action: 'published' | 'edited' | 'deleted'; actorId: string | null }): Promise<void> {
    const r = await tx.release.findUniqueOrThrow({
      where: { id: input.releaseId },
      select: { id: true, repositoryId: true, tagName: true, targetSha: true, title: true, notes: true, isPrerelease: true, isDraft: true, publishedAt: true, createdAt: true, author: { select: userSelect } },
    });
    // Drafts are private working copies: their edits and deletion are not events.
    if (r.isDraft && input.action !== 'published') return;
    await this.emit(tx, {
      repositoryId: r.repositoryId,
      event: 'release',
      action: input.action,
      actorId: input.actorId,
      build: (repo) => ({
        release: {
          id: r.id,
          tagName: r.tagName,
          targetSha: r.targetSha,
          name: r.title,
          body: r.notes,
          prerelease: r.isPrerelease,
          url: `${repo.url}/releases/tag/${encodeURIComponent(r.tagName)}`,
          author: this.user(r.author),
          createdAt: r.createdAt.toISOString(),
          publishedAt: r.publishedAt?.toISOString() ?? null,
        },
      }),
    });
  }

  async status(tx: Db, input: { repositoryId: string; actorId: string | null; sha: string; context: string; state: string; description: string; targetUrl: string | null; createdAt: Date }): Promise<void> {
    await this.emit(tx, {
      repositoryId: input.repositoryId,
      event: 'status',
      action: input.state.toLowerCase(),
      actorId: input.actorId,
      build: (repo) => ({
        sha: input.sha,
        context: input.context,
        state: input.state.toLowerCase(),
        description: input.description,
        // CI writes run links relative to the site.
        targetUrl: input.targetUrl?.startsWith('/') ? `${this.origin}${input.targetUrl}` : input.targetUrl,
        commitUrl: `${repo.url}/commit/${input.sha}`,
        createdAt: input.createdAt.toISOString(),
      }),
    });
  }

  private commentData(
    c: { id: string; body: string; createdAt: Date; editedAt: Date | null; deletedAt: Date | null; author: { id: string; username: string; displayName: string } },
    url: string,
  ): Json {
    return {
      id: c.id,
      // A deleted comment's text is gone for readers in the UI; it is not sent either.
      body: c.deletedAt ? '' : c.body,
      author: this.user(c.author),
      url,
      createdAt: c.createdAt.toISOString(),
      editedAt: c.editedAt?.toISOString() ?? null,
      deletedAt: c.deletedAt?.toISOString() ?? null,
    };
  }

  private async pullRequestData(tx: Db, id: string, repo: RepoRef): Promise<Json> {
    const pr = await tx.pullRequest.findUniqueOrThrow({
      where: { id },
      select: {
        id: true,
        number: true,
        title: true,
        body: true,
        state: true,
        isDraft: true,
        sourceBranch: true,
        targetBranch: true,
        headSha: true,
        baseSha: true,
        mergeCommitSha: true,
        mergedAt: true,
        closedAt: true,
        createdAt: true,
        updatedAt: true,
        author: { select: userSelect },
        mergedBy: { select: userSelect },
      },
    });
    return {
      id: pr.id,
      number: pr.number,
      title: pr.title,
      body: pr.body,
      state: pr.state.toLowerCase(),
      draft: pr.isDraft,
      url: `${repo.url}/pull/${pr.number}`,
      author: this.user(pr.author),
      head: { ref: pr.sourceBranch, sha: pr.headSha },
      base: { ref: pr.targetBranch, sha: pr.baseSha },
      mergeCommitSha: pr.mergeCommitSha,
      mergedBy: this.user(pr.mergedBy),
      mergedAt: pr.mergedAt?.toISOString() ?? null,
      closedAt: pr.closedAt?.toISOString() ?? null,
      createdAt: pr.createdAt.toISOString(),
      updatedAt: pr.updatedAt.toISOString(),
    };
  }

  private async issueData(tx: Db, id: string, repo: RepoRef): Promise<Json> {
    const issue = await tx.issue.findUniqueOrThrow({
      where: { id },
      select: {
        id: true,
        number: true,
        title: true,
        body: true,
        state: true,
        closeReason: true,
        closedAt: true,
        createdAt: true,
        updatedAt: true,
        author: { select: userSelect },
        labels: { select: { label: { select: { name: true } } } },
        assignees: { select: { user: { select: { username: true } } } },
      },
    });
    return {
      id: issue.id,
      number: issue.number,
      title: issue.title,
      body: issue.body,
      state: issue.state.toLowerCase(),
      closeReason: issue.closeReason?.toLowerCase() ?? null,
      url: `${repo.url}/issues/${issue.number}`,
      author: this.user(issue.author),
      labels: issue.labels.map((l) => l.label.name).sort(),
      assignees: issue.assignees.map((a) => a.user.username).sort(),
      closedAt: issue.closedAt?.toISOString() ?? null,
      createdAt: issue.createdAt.toISOString(),
      updatedAt: issue.updatedAt.toISOString(),
    };
  }
}

export interface RepoRef extends Json {
  id: string;
  fullName: string;
  defaultBranch: string;
  url: string;
}

export type PullRequestAction = 'opened' | 'edited' | 'closed' | 'reopened' | 'merged' | 'synchronize' | 'ready_for_review' | 'converted_to_draft';
export type IssueAction = 'opened' | 'edited' | 'closed' | 'reopened' | 'labeled' | 'unlabeled' | 'assigned' | 'unassigned';
export type CommentAction = 'created' | 'edited' | 'deleted';
