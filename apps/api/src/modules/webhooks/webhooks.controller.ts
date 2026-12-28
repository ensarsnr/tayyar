import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, Patch, Post, Put, Query } from '@nestjs/common';
import {
  CreateWebhookRequestSchema,
  CreateWebhookTargetRequestSchema,
  UpdateWebhookRequestSchema,
  UpdateWebhookSettingsRequestSchema,
  UuidParamSchema,
  type CreateWebhookRequest,
  type CreateWebhookTargetRequest,
  type UpdateWebhookRequest,
  type UpdateWebhookSettingsRequest,
  type Webhook,
  type WebhookDelivery,
  type WebhookDeliveryDetail,
  type WebhookDeliveryList,
  type WebhookSettings,
  type WebhookTarget,
  type WebhookWithSecret,
} from '@tayyar/shared';
import { z } from 'zod';
import { Client, type ClientContext } from '../../core/http/client-context.js';
import { CurrentAuth, Roles, type AuthContext } from '../auth/auth.decorators.js';
import { CurrentGrant, RequirePermission, type ResourceGrant } from '../rbac/permission.guard.js';
import { RepositoryResolver, type ResolvedRepository } from '../repositories/repository.resolver.js';
import { WebhookTargetsService } from './webhook-targets.service.js';
import { WebhooksService } from './webhooks.service.js';

type Grant = ResourceGrant<ResolvedRepository>;

const DeliveryCursorSchema = z.strictObject({ cursor: z.uuid().optional() });
const actorOf = (auth: AuthContext) => ({ type: 'USER' as const, id: auth.user.id, username: auth.user.username });

/**
 * Repository webhooks (ADR-087 §2): MAINTAINER and above. Session only, like
 * deploy targets: a token cannot create something that holds a secret.
 */
@Controller('v1/repos/:namespace/:repo/hooks')
export class WebhooksController {
  constructor(private readonly hooks: WebhooksService) {}

  @Get()
  @RequirePermission('webhook.manage', RepositoryResolver)
  list(@CurrentGrant() grant: Grant): Promise<Webhook[]> {
    return this.hooks.list(grant);
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @RequirePermission('webhook.manage', RepositoryResolver)
  create(
    @CurrentGrant() grant: Grant,
    @CurrentAuth() auth: AuthContext,
    @Body({ schema: CreateWebhookRequestSchema }) body: CreateWebhookRequest,
    @Client() client: ClientContext,
  ): Promise<WebhookWithSecret> {
    return this.hooks.create(grant, actorOf(auth), body, client);
  }

  @Get(':id')
  @RequirePermission('webhook.manage', RepositoryResolver)
  get(@CurrentGrant() grant: Grant, @Param('id', { schema: UuidParamSchema }) id: string): Promise<Webhook> {
    return this.hooks.get(grant, id);
  }

  @Patch(':id')
  @RequirePermission('webhook.manage', RepositoryResolver)
  update(
    @CurrentGrant() grant: Grant,
    @CurrentAuth() auth: AuthContext,
    @Param('id', { schema: UuidParamSchema }) id: string,
    @Body({ schema: UpdateWebhookRequestSchema }) body: UpdateWebhookRequest,
    @Client() client: ClientContext,
  ): Promise<Webhook> {
    return this.hooks.update(grant, actorOf(auth), id, body, client);
  }

  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermission('webhook.manage', RepositoryResolver)
  async remove(@CurrentGrant() grant: Grant, @CurrentAuth() auth: AuthContext, @Param('id', { schema: UuidParamSchema }) id: string, @Client() client: ClientContext): Promise<void> {
    await this.hooks.remove(grant, actorOf(auth), id, client);
  }

  @Post(':id/secret')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('webhook.manage', RepositoryResolver)
  regenerate(@CurrentGrant() grant: Grant, @CurrentAuth() auth: AuthContext, @Param('id', { schema: UuidParamSchema }) id: string, @Client() client: ClientContext): Promise<WebhookWithSecret> {
    return this.hooks.regenerateSecret(grant, actorOf(auth), id, client);
  }

  @Post(':id/test')
  @HttpCode(HttpStatus.ACCEPTED)
  @RequirePermission('webhook.manage', RepositoryResolver)
  test(@CurrentGrant() grant: Grant, @CurrentAuth() auth: AuthContext, @Param('id', { schema: UuidParamSchema }) id: string): Promise<WebhookDelivery> {
    return this.hooks.test(grant, actorOf(auth), id);
  }

  @Get(':id/deliveries')
  @RequirePermission('webhook.manage', RepositoryResolver)
  deliveries(@CurrentGrant() grant: Grant, @Param('id', { schema: UuidParamSchema }) id: string, @Query({ schema: DeliveryCursorSchema }) q: z.infer<typeof DeliveryCursorSchema>): Promise<WebhookDeliveryList> {
    return this.hooks.deliveries(grant, id, q.cursor);
  }

  @Get(':id/deliveries/:deliveryId')
  @RequirePermission('webhook.manage', RepositoryResolver)
  delivery(@CurrentGrant() grant: Grant, @Param('id', { schema: UuidParamSchema }) id: string, @Param('deliveryId', { schema: UuidParamSchema }) deliveryId: string): Promise<WebhookDeliveryDetail> {
    return this.hooks.delivery(grant, id, deliveryId);
  }

  @Post(':id/deliveries/:deliveryId/redeliver')
  @HttpCode(HttpStatus.ACCEPTED)
  @RequirePermission('webhook.manage', RepositoryResolver)
  redeliver(
    @CurrentGrant() grant: Grant,
    @CurrentAuth() auth: AuthContext,
    @Param('id', { schema: UuidParamSchema }) id: string,
    @Param('deliveryId', { schema: UuidParamSchema }) deliveryId: string,
    @Client() client: ClientContext,
  ): Promise<WebhookDelivery> {
    return this.hooks.redeliver(grant, actorOf(auth), id, deliveryId, client);
  }
}

/** "Webhook targets" (ADR-087 §3): ADMIN changes them, AUDITOR can look. */
@Roles('ADMIN', 'AUDITOR')
@Controller('v1/admin/webhooks')
export class WebhookAdminController {
  constructor(private readonly targets: WebhookTargetsService) {}

  @Get('settings')
  settings(): Promise<WebhookSettings> {
    return this.targets.settings();
  }

  @Roles('ADMIN')
  @Put('settings')
  update(@CurrentAuth() auth: AuthContext, @Body({ schema: UpdateWebhookSettingsRequestSchema }) body: UpdateWebhookSettingsRequest, @Client() client: ClientContext): Promise<WebhookSettings> {
    return this.targets.setAllowPublic(body.allowPublic, actorOf(auth), client);
  }

  @Roles('ADMIN')
  @Post('targets')
  @HttpCode(HttpStatus.CREATED)
  addTarget(@CurrentAuth() auth: AuthContext, @Body({ schema: CreateWebhookTargetRequestSchema }) body: CreateWebhookTargetRequest, @Client() client: ClientContext): Promise<WebhookTarget> {
    return this.targets.addTarget(body, actorOf(auth), client);
  }

  @Roles('ADMIN')
  @Delete('targets/:id')
  @HttpCode(HttpStatus.NO_CONTENT)
  async removeTarget(@CurrentAuth() auth: AuthContext, @Param('id', { schema: UuidParamSchema }) id: string, @Client() client: ClientContext): Promise<void> {
    await this.targets.removeTarget(id, actorOf(auth), client);
  }
}
