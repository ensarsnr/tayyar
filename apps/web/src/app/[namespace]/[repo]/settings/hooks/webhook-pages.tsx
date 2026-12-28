"use client";

import {
  SUBSCRIBABLE_EVENTS,
  WebhookUrlSchema,
  webhooksPath,
  type Repository,
  type Webhook,
  type WebhookDelivery,
  type WebhookDeliveryDetail,
  type WebhookDeliveryList,
  type WebhookEventName,
  type WebhookWithSecret,
} from "@tayyar/shared";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { Alert, Box, BoxHeader, Breadcrumb, Button, Card, Checkbox, Field, OneTimeSecret, RelativeTime } from "@/components/ui";
import { api, messageFor } from "@/lib/api";
import { useMessages } from "@/i18n";
import { RepoHeader } from "../../repo-header";
import { useRepo } from "../../use-repo";
import { shortUrl, webhookHref, WebhookStateLabel } from "../webhooks";

type Messages = ReturnType<typeof useMessages>["settings"]["webhooks"];

const settingsHref = (fullName: string) => `/${fullName}/settings#webhooklar`;

function Frame({ repo, title, children }: { repo: Repository; title: string; children: React.ReactNode }) {
  const m = useMessages().settings.webhooks;
  return (
    <>
      <RepoHeader repo={repo} active="settings" />
      <Breadcrumb parts={[{ label: m.title, href: settingsHref(repo.fullName) }, { label: title }]} />
      {children}
    </>
  );
}

/** URL, events and the on/off switch; the same form for a new and an existing webhook. */
function WebhookForm({ initial, submitLabel, busy, onSubmit }: { initial?: Webhook; submitLabel: string; busy: boolean; onSubmit: (input: { url: string; events: WebhookEventName[]; active: boolean }) => void }) {
  const all = useMessages();
  const m = all.settings.webhooks;
  const [error, setError] = useState<string | null>(null);
  const selected = new Set(initial?.events ?? ["push"]);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const url = WebhookUrlSchema.safeParse(String(form.get("url") ?? ""));
    if (!url.success) {
      setError(all.errors.codes.webhook_url_invalid);
      return;
    }
    const events = SUBSCRIBABLE_EVENTS.filter((e) => form.get(`event-${e}`) === "on");
    if (events.length === 0) {
      setError(m.eventsRequired);
      return;
    }
    setError(null);
    onSubmit({ url: url.data, events, active: form.get("active") === "on" });
  }

  return (
    <form onSubmit={submit} className="flex flex-col gap-4" aria-label={submitLabel}>
      {error && <Alert>{error}</Alert>}
      <Field label={m.url} name="url" type="url" required maxLength={2048} spellCheck={false} defaultValue={initial?.url ?? ""} placeholder="https://chat.example.com/hooks/…" hint={m.urlHint} />
      <fieldset className="flex flex-col gap-2">
        <legend className="mb-1 text-sm font-semibold">{m.events}</legend>
        {SUBSCRIBABLE_EVENTS.map((e) => (
          <Checkbox key={e} name={`event-${e}`} label={m.eventLabels[e]} defaultChecked={selected.has(e)} />
        ))}
      </fieldset>
      <Checkbox name="active" label={m.activeLabel} defaultChecked={initial?.active ?? true} />
      <div>
        <Button type="submit" disabled={busy}>
          {submitLabel}
        </Button>
      </div>
    </form>
  );
}

/** /<ns>/<repo>/settings/hooks/new */
export function NewWebhook() {
  const { repo, failure } = useRepo();
  const [created, setCreated] = useState<WebhookWithSecret | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const m = useMessages().settings.webhooks;
  if (failure) return <Alert>{failure}</Alert>;
  if (!repo) return null;

  async function create(input: { url: string; events: WebhookEventName[]; active: boolean }) {
    setBusy(true);
    setError(null);
    try {
      setCreated(await api<WebhookWithSecret>(webhooksPath(repo!.fullName), { method: "POST", body: input }));
    } catch (err) {
      setError(messageFor(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Frame repo={repo} title={m.newTitle}>
      <Card title={m.newTitle} description={m.description}>
        {error && <Alert>{error}</Alert>}
        {created ? (
          <OneTimeSecret label={m.secretLabel} value={created.secret}>
            <Link href={webhookHref(repo.fullName, created.webhook.id)} className="mt-2 inline-block font-medium text-accent hover:underline">
              {m.secretHide}
            </Link>
          </OneTimeSecret>
        ) : (
          <WebhookForm submitLabel={m.create} busy={busy} onSubmit={(input) => void create(input)} />
        )}
      </Card>
    </Frame>
  );
}

/** /<ns>/<repo>/settings/hooks/<id>: settings, secret, test and the delivery log. */
export function WebhookDetail() {
  const { repo, failure } = useRepo();
  const params = useParams<{ id: string }>();
  const router = useRouter();
  const [hook, setHook] = useState<Webhook | null>(null);
  const [secret, setSecret] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [reloadDeliveries, setReloadDeliveries] = useState(0);
  const m = useMessages().settings.webhooks;
  const base = repo ? `${webhooksPath(repo.fullName)}/${params.id}` : null;

  const load = useCallback(() => {
    if (!base) return;
    api<Webhook>(base).then(setHook, (err) => setError(messageFor(err)));
  }, [base]);
  useEffect(load, [load]);

  if (failure) return <Alert>{failure}</Alert>;
  if (!repo || !base) return null;

  async function run<T>(action: () => Promise<T>, done: string | null, after?: (value: T) => void) {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const value = await action();
      after?.(value);
      if (done) setNotice(done);
      load();
      setReloadDeliveries((n) => n + 1);
    } catch (err) {
      setError(messageFor(err));
    } finally {
      setBusy(false);
    }
  }

  const save = (input: { url: string; events: WebhookEventName[]; active: boolean }) => void run(() => api<Webhook>(base, { method: "PATCH", body: input }), m.saved);
  const regenerate = () => {
    if (!window.confirm(m.confirmRegenerate)) return;
    void run(() => api<WebhookWithSecret>(`${base}/secret`, { method: "POST" }), null, (r) => setSecret(r.secret));
  };
  const test = () => void run(() => api(`${base}/test`, { method: "POST" }), m.testSent);
  const remove = () => {
    if (!hook || !window.confirm(m.confirmRemove(shortUrl(hook.url)))) return;
    void run(() => api(base, { method: "DELETE" }), null, () => router.push(settingsHref(repo.fullName)));
  };

  return (
    <Frame repo={repo} title={hook ? shortUrl(hook.url) : m.title}>
      {error && <Alert>{error}</Alert>}
      {notice && <Alert kind="success">{notice}</Alert>}
      {secret && (
        <OneTimeSecret label={m.secretLabel} value={secret}>
          <Button type="button" variant="secondary" className="mt-2" onClick={() => setSecret(null)}>
            {m.secretHide}
          </Button>
        </OneTimeSecret>
      )}
      {hook && (
        <Card
          title={shortUrl(hook.url)}
          description={m.secretSet}
          actions={
            <div className="flex flex-wrap items-center gap-2">
              <WebhookStateLabel hook={hook} />
              <Button type="button" size="sm" variant="secondary" disabled={busy || !hook.active} onClick={test}>
                {m.test}
              </Button>
              <Button type="button" size="sm" variant="secondary" disabled={busy} onClick={regenerate}>
                {m.regenerate}
              </Button>
            </div>
          }
        >
          <WebhookForm key={hook.updatedAt} initial={hook} submitLabel={m.save} busy={busy} onSubmit={save} />
        </Card>
      )}
      {hook && <Deliveries base={base} active={hook.active} reload={reloadDeliveries} m={m} onRedeliver={(id) => void run(() => api(`${base}/deliveries/${id}/redeliver`, { method: "POST" }), m.redelivered)} busy={busy} />}
      {hook && (
        <div>
          <Button type="button" variant="outline-danger" disabled={busy} onClick={remove}>
            {m.remove}
          </Button>
        </div>
      )}
    </Frame>
  );
}

function Deliveries({ base, active, reload, m, onRedeliver, busy }: { base: string; active: boolean; reload: number; m: Messages; onRedeliver: (id: string) => void; busy: boolean }) {
  const [items, setItems] = useState<WebhookDelivery[] | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(() => {
    api<WebhookDeliveryList>(`${base}/deliveries`).then(
      (r) => {
        setItems(r.items);
        setCursor(r.nextCursor);
      },
      (err) => setError(messageFor(err)),
    );
  }, [base]);
  useEffect(load, [load, reload]);

  function more() {
    if (!cursor) return;
    api<WebhookDeliveryList>(`${base}/deliveries?${new URLSearchParams({ cursor })}`).then(
      (r) => {
        setItems((prev) => [...(prev ?? []), ...r.items]);
        setCursor(r.nextCursor);
      },
      (err) => setError(messageFor(err)),
    );
  }

  return (
    <Box aria-label={m.deliveries}>
      <BoxHeader>
        <span className="font-semibold">{m.deliveries}</span>
        <Button type="button" size="sm" variant="secondary" className="ml-auto" onClick={load}>
          {m.refresh}
        </Button>
      </BoxHeader>
      {error && <Alert>{error}</Alert>}
      {items && items.length === 0 && <p className="px-4 py-3 text-sm text-muted">{m.noDeliveries}</p>}
      <ul className="divide-y divide-line-muted text-sm">
        {items?.map((d) => (
          <li key={d.id} data-testid={`delivery-${d.id}`}>
            <div className="flex flex-wrap items-center gap-3 px-4 py-2">
              <button type="button" className="flex min-w-0 flex-1 flex-wrap items-center gap-3 text-left" aria-expanded={open === d.id} onClick={() => setOpen((o) => (o === d.id ? null : d.id))}>
                <span aria-hidden className={d.status === "SUCCEEDED" ? "text-success" : d.status === "PENDING" ? "text-attention" : "text-danger"}>
                  {d.status === "SUCCEEDED" ? "✓" : d.status === "PENDING" ? "•" : "✗"}
                </span>
                <span className="font-mono">{d.action ? `${d.event}.${d.action}` : d.event}</span>
                <span className={d.status === "SUCCEEDED" ? "text-success" : "text-muted"}>{d.responseStatus ?? m.statusLabels[d.status]}</span>
                {d.errorCode && d.errorCode !== "http_status" && <span className="text-danger">{m.deliveryErrors[d.errorCode] ?? d.errorCode}</span>}
                <span className="text-xs text-muted">{m.attempts(d.attempts)}</span>
                {d.redeliveryOf && <span className="text-xs text-muted">{m.redeliveryOf}</span>}
                {d.durationMs !== null && <span className="text-xs text-muted">{m.duration(d.durationMs)}</span>}
                <span className="ml-auto text-xs text-muted">
                  <RelativeTime value={d.finishedAt ?? d.createdAt} />
                  {d.nextAttemptAt && (
                    <>
                      {" · "}
                      {m.nextAttempt} <RelativeTime value={d.nextAttemptAt} />
                    </>
                  )}
                </span>
              </button>
              <Button type="button" size="sm" variant="secondary" disabled={busy || !active} onClick={() => onRedeliver(d.id)}>
                {m.redeliver}
              </Button>
            </div>
            {open === d.id && <DeliveryDetail url={`${base}/deliveries/${d.id}`} m={m} />}
          </li>
        ))}
      </ul>
      {cursor && (
        <div className="px-4 py-2">
          <Button type="button" size="sm" variant="secondary" onClick={more}>
            {m.loadMore}
          </Button>
        </div>
      )}
    </Box>
  );
}

function DeliveryDetail({ url, m }: { url: string; m: Messages }) {
  const [detail, setDetail] = useState<WebhookDeliveryDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    api<WebhookDeliveryDetail>(url).then(setDetail, (err) => setError(messageFor(err)));
  }, [url]);
  if (error) return <Alert>{error}</Alert>;
  if (!detail) return null;
  const headers = (h: Record<string, string> | null) =>
    h
      ? Object.entries(h)
          .map(([k, v]) => `${k}: ${v}`)
          .join("\n")
      : "";
  const pretty = (body: string | null) => {
    if (body === null) return null;
    try {
      return JSON.stringify(JSON.parse(body), null, 2);
    } catch {
      return body;
    }
  };
  return (
    <div className="grid gap-3 border-t border-line-muted bg-subtle px-4 py-3 md:grid-cols-2">
      <section className="flex min-w-0 flex-col gap-1">
        <h3 className="text-xs font-semibold uppercase text-muted">{m.request}</h3>
        <pre className="overflow-x-auto whitespace-pre-wrap break-all rounded-md border border-line bg-canvas p-2 font-mono text-xs">{headers(detail.requestHeaders)}</pre>
        <pre className="max-h-96 overflow-auto rounded-md border border-line bg-canvas p-2 font-mono text-xs">{pretty(detail.requestBody) ?? m.notRendered}</pre>
      </section>
      <section className="flex min-w-0 flex-col gap-1">
        <h3 className="text-xs font-semibold uppercase text-muted">{m.response}</h3>
        {detail.responseStatus === null ? (
          <p className="text-sm text-muted">{m.noResponse}</p>
        ) : (
          <>
            <pre className="overflow-x-auto whitespace-pre-wrap break-all rounded-md border border-line bg-canvas p-2 font-mono text-xs">{`HTTP ${detail.responseStatus}\n${headers(detail.responseHeaders)}`}</pre>
            <pre className="max-h-96 overflow-auto whitespace-pre-wrap break-all rounded-md border border-line bg-canvas p-2 font-mono text-xs">{detail.responseBody ?? ""}</pre>
          </>
        )}
      </section>
    </div>
  );
}
