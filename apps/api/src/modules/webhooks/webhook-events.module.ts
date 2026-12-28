import { Global, Module } from '@nestjs/common';
import { WebhookEmitter } from './webhook-emitter.js';

/**
 * The emitter alone (ADR-087 §6), global and without dependencies, so the
 * modules that produce events (repositories, pull requests, issues, releases,
 * CI) can use it without an import cycle through the webhooks module.
 */
@Global()
@Module({ providers: [WebhookEmitter], exports: [WebhookEmitter] })
export class WebhookEventsModule {}
