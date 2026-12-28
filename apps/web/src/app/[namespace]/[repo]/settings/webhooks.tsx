"use client";

import { WEBHOOKS_MAX, webhooksPath, type Repository, type Webhook } from "@tayyar/shared";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { Alert, Card, Label, LinkButton, RelativeTime } from "@/components/ui";
import { api, messageFor } from "@/lib/api";
import { useMessages } from "@/i18n";

export const webhookHref = (fullName: string, id: string) => `/${fullName}/settings/hooks/${id}`;
export const newWebhookHref = (fullName: string) => `/${fullName}/settings/hooks/new`;

/** Host and the start of the path: the rest may carry a token and is long anyway. */
export function shortUrl(url: string): string {
  try {
    const u = new URL(url);
    const path = u.pathname.length > 24 ? `${u.pathname.slice(0, 24)}…` : u.pathname;
    return `${u.protocol}//${u.host}${path === "/" ? "" : path}${u.search ? "…" : ""}`;
  } catch {
    return url;
  }
}

/** The state of a webhook in one word: off, failing or fine (ADR-087 §13). */
export function WebhookStateLabel({ hook }: { hook: Pick<Webhook, "active" | "failing"> }) {
  const m = useMessages().settings.webhooks;
  if (!hook.active) return <Label>{m.inactive}</Label>;
  if (hook.failing) return <Label tone="danger">{m.failing}</Label>;
  return <Label tone="success">{m.active}</Label>;
}

/**
 * "Webhooks" in the repository settings (ADR-087 §13, layout "list + detail
 * page" chosen by the product owner): the list; each row opens its page.
 */
export function Webhooks({ repo }: { repo: Repository }) {
  const [list, setList] = useState<Webhook[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const m = useMessages().settings.webhooks;

  const load = useCallback(() => {
    api<Webhook[]>(webhooksPath(repo.fullName)).then(setList, (err) => setError(messageFor(err)));
  }, [repo.fullName]);
  useEffect(load, [load]);

  const full = (list?.length ?? 0) >= WEBHOOKS_MAX;
  return (
    <Card
      title={m.title}
      description={m.description}
      actions={
        full ? undefined : (
          <LinkButton href={newWebhookHref(repo.fullName)} size="sm" variant="secondary">
            {m.add}
          </LinkButton>
        )
      }
    >
      {error && <Alert>{error}</Alert>}
      {list && list.length === 0 && <p className="text-sm text-muted">{m.none}</p>}
      {list && list.length > 0 && (
        <ul className="divide-y divide-line-muted rounded-md border border-line text-sm" aria-label={m.list}>
          {list.map((h) => (
            <li key={h.id}>
              <Link href={webhookHref(repo.fullName, h.id)} className="flex flex-wrap items-center gap-3 px-3 py-2.5 hover:bg-subtle" data-testid={`webhook-${h.id}`}>
                <div className="flex min-w-0 flex-1 flex-col gap-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="truncate font-mono font-medium">{shortUrl(h.url)}</span>
                    <WebhookStateLabel hook={h} />
                  </div>
                  <p className="text-xs text-muted">
                    {h.events.map((e) => m.eventLabels[e]).join(", ")}
                    {" · "}
                    {m.lastDelivery}{" "}
                    {h.lastDelivery ? (
                      <>
                        <span className={h.lastDelivery.status === "SUCCEEDED" ? "text-success" : "text-danger"}>
                          {h.lastDelivery.responseStatus ?? m.statusLabels[h.lastDelivery.status]}
                        </span>{" "}
                        <RelativeTime value={h.lastDelivery.at} />
                      </>
                    ) : (
                      m.neverDelivered
                    )}
                  </p>
                </div>
                <span aria-hidden className="text-muted">
                  ›
                </span>
              </Link>
            </li>
          ))}
        </ul>
      )}
      {full && <p className="text-xs text-muted">{m.max(WEBHOOKS_MAX)}</p>}
    </Card>
  );
}
