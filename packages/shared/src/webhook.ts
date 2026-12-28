import { z } from 'zod';
import { CommitStatusStateSchema } from './ci.js';

/**
 * Repository webhooks and externally written commit statuses (ADR-087).
 * The payload schemas of the deliveries themselves live in `webhook-payload.ts`.
 */

export const WEBHOOK_EVENTS = ['push', 'pull_request', 'pull_request_review', 'issues', 'comment', 'release', 'status', 'ping'] as const;
export const WebhookEventSchema = z.enum(WEBHOOK_EVENTS);
export type WebhookEventName = z.infer<typeof WebhookEventSchema>;
/** Events a maintainer can subscribe to; `ping` is always sent on creation and by "send test". */
export const SUBSCRIBABLE_EVENTS = WEBHOOK_EVENTS.filter((e) => e !== 'ping');

export const WEBHOOKS_MAX = 20;
export const WEBHOOK_URL_MAX = 2048;
export const WEBHOOK_TARGET_NOTE_MAX = 200;
/** Pending deliveries per webhook beyond which new ones are skipped (§10). */
export const WEBHOOK_PENDING_MAX = 1000;
/** Retry delays after a failed attempt, in minutes: 6 attempts in all (§10). */
export const WEBHOOK_RETRY_MINUTES = [1, 5, 30, 120, 360] as const;
export const WEBHOOK_BODY_MAX = 256 * 1024;

export const webhooksPath = (fullName: string): string => `/api/v1/repos/${fullName}/hooks`;
export const WEBHOOK_ADMIN_PATHS = {
  settings: '/api/v1/admin/webhooks/settings',
  targets: '/api/v1/admin/webhooks/targets',
} as const;
export const commitStatusWritePath = (fullName: string, sha: string): string => `/api/v1/repos/${fullName}/statuses/${sha}`;

export const WebhookUrlSchema = z
  .string()
  .trim()
  .max(WEBHOOK_URL_MAX)
  .refine((v) => {
    try {
      const u = new URL(v);
      return (u.protocol === 'https:' || u.protocol === 'http:') && !u.username && !u.password && u.hostname.length > 0;
    } catch {
      return false;
    }
  }, 'webhook_url_invalid');

const EventsSchema = z
  .array(z.enum(SUBSCRIBABLE_EVENTS as [Exclude<WebhookEventName, 'ping'>, ...Exclude<WebhookEventName, 'ping'>[]]))
  .min(1)
  .refine((e) => new Set(e).size === e.length, 'webhook_event_duplicate');

export const CreateWebhookRequestSchema = z.strictObject({
  url: WebhookUrlSchema,
  events: EventsSchema.default(['push']),
  active: z.boolean().default(true),
});
export type CreateWebhookRequest = z.infer<typeof CreateWebhookRequestSchema>;

export const UpdateWebhookRequestSchema = z
  .strictObject({ url: WebhookUrlSchema, events: EventsSchema, active: z.boolean() })
  .partial()
  .refine((v) => Object.keys(v).length > 0, 'webhook_update_empty');
export type UpdateWebhookRequest = z.infer<typeof UpdateWebhookRequestSchema>;

export const WebhookDeliveryStatusSchema = z.enum(['PENDING', 'SUCCEEDED', 'FAILED', 'SKIPPED']);
export type WebhookDeliveryStatus = z.infer<typeof WebhookDeliveryStatusSchema>;

export const WebhookSchema = z.object({
  id: z.uuid(),
  url: z.string(),
  events: z.array(WebhookEventSchema),
  active: z.boolean(),
  /** The secret is never sent again after creation or regeneration. */
  secretSet: z.literal(true),
  /** State of the latest finished delivery; null before the first one. */
  lastDelivery: z.object({ status: WebhookDeliveryStatusSchema, responseStatus: z.number().nullable(), at: z.iso.datetime() }).nullable(),
  /** More than WEBHOOK_PENDING_MAX pending, or the latest delivery failed. */
  failing: z.boolean(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});
export type Webhook = z.infer<typeof WebhookSchema>;

/** On creation and regeneration only: the secret, once. */
export const WebhookWithSecretSchema = z.object({ webhook: WebhookSchema, secret: z.string() });
export type WebhookWithSecret = z.infer<typeof WebhookWithSecretSchema>;

export const WebhookDeliverySchema = z.object({
  id: z.uuid(),
  event: WebhookEventSchema,
  action: z.string().nullable(),
  status: WebhookDeliveryStatusSchema,
  attempts: z.number(),
  responseStatus: z.number().nullable(),
  durationMs: z.number().nullable(),
  /** a short code such as `timeout` or `address_not_allowed`, translated in the UI */
  errorCode: z.string().nullable(),
  redeliveryOf: z.uuid().nullable(),
  createdAt: z.iso.datetime(),
  finishedAt: z.iso.datetime().nullable(),
  nextAttemptAt: z.iso.datetime().nullable(),
});
export type WebhookDelivery = z.infer<typeof WebhookDeliverySchema>;

export const WebhookDeliveryDetailSchema = WebhookDeliverySchema.extend({
  requestHeaders: z.record(z.string(), z.string()).nullable(),
  /** null until the body is rendered by the first attempt */
  requestBody: z.string().nullable(),
  responseHeaders: z.record(z.string(), z.string()).nullable(),
  responseBody: z.string().nullable(),
});
export type WebhookDeliveryDetail = z.infer<typeof WebhookDeliveryDetailSchema>;

export const WebhookDeliveryListSchema = z.object({ items: z.array(WebhookDeliverySchema), nextCursor: z.string().nullable() });
export type WebhookDeliveryList = z.infer<typeof WebhookDeliveryListSchema>;

// ---------- administrator: targets (§3) ----------

export const WebhookTargetKindSchema = z.enum(['host', 'suffix', 'cidr']);

export const CreateWebhookTargetRequestSchema = z.strictObject({
  /** `ci.example.com`, `*.example.com`, `10.1.2.3` or `10.1.0.0/16` (validated by the API) */
  pattern: z.string().trim().min(1).max(253),
  allowHttp: z.boolean().default(false),
  note: z.string().trim().max(WEBHOOK_TARGET_NOTE_MAX).default(''),
});
export type CreateWebhookTargetRequest = z.infer<typeof CreateWebhookTargetRequestSchema>;

export const WebhookTargetSchema = z.object({
  id: z.uuid(),
  pattern: z.string(),
  kind: WebhookTargetKindSchema,
  allowHttp: z.boolean(),
  note: z.string(),
  createdAt: z.iso.datetime(),
});
export type WebhookTarget = z.infer<typeof WebhookTargetSchema>;

export const WebhookSettingsSchema = z.object({
  allowPublic: z.boolean(),
  targets: z.array(WebhookTargetSchema),
  /** Webhooks across all repositories, for the admin card. */
  webhookCount: z.number(),
});
export type WebhookSettings = z.infer<typeof WebhookSettingsSchema>;

export const UpdateWebhookSettingsRequestSchema = z.strictObject({ allowPublic: z.boolean() });
export type UpdateWebhookSettingsRequest = z.infer<typeof UpdateWebhookSettingsRequestSchema>;

// ---------- external commit statuses (§11) ----------

export const COMMIT_STATUS_CONTEXTS_PER_SHA_MAX = 50;
export const COMMIT_STATUS_HISTORY_PER_CONTEXT_MAX = 100;

/** `ci` and `ci/…` belong to the built-in CI (ADR-087 §11), case-insensitively. */
export function isReservedStatusContext(context: string): boolean {
  const c = context.trim().toLowerCase();
  return c === 'ci' || c.startsWith('ci/');
}

export const CommitStatusContextSchema = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .regex(/^[^\u0000-\u001f\u007f]+$/, 'status_context_invalid');

export const CreateCommitStatusRequestSchema = z.strictObject({
  state: CommitStatusStateSchema,
  context: CommitStatusContextSchema,
  description: z.string().trim().max(140).default(''),
  targetUrl: z
    .string()
    .trim()
    .max(WEBHOOK_URL_MAX)
    .regex(/^https?:\/\/\S+$/, 'status_target_url_invalid')
    .nullable()
    .default(null),
});
export type CreateCommitStatusRequest = z.infer<typeof CreateCommitStatusRequestSchema>;
