import { Module } from '@nestjs/common';
import { GitModule } from '../git/git.module.js';
import { CommitStatusWriteController, CommitStatusWriteService } from './commit-status-write.js';
import { RbacModule } from '../rbac/rbac.module.js';
import { RepositoriesModule } from '../repositories/repositories.module.js';
import { WebhookPayloadRenderer } from './webhook-payload.js';
import { WEBHOOK_HTTP_OPTIONS, WebhookSenderJobs } from './webhook-sender.jobs.js';
import { WebhookTargetsService } from './webhook-targets.service.js';
import { WebhookAdminController, WebhooksController } from './webhooks.controller.js';
import { WebhooksService } from './webhooks.service.js';

/** Repository webhooks, their deliveries and the administrator's target settings (ADR-087). */
@Module({
  imports: [RbacModule, GitModule, RepositoriesModule],
  controllers: [WebhooksController, WebhookAdminController, CommitStatusWriteController],
  providers: [WebhooksService, CommitStatusWriteService, WebhookTargetsService, WebhookPayloadRenderer, WebhookSenderJobs, { provide: WEBHOOK_HTTP_OPTIONS, useValue: {} }],
  exports: [WebhookTargetsService, WebhookSenderJobs],
})
export class WebhooksModule {}
