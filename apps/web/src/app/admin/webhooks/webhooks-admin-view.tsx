"use client";

import { WEBHOOK_ADMIN_PATHS, type WebhookSettings, type WebhookTarget } from "@tayyar/shared";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { Alert, Button, Card, Checkbox, Field, Label, RelativeTime } from "@/components/ui";
import { api, messageFor } from "@/lib/api";
import { useRequireSession } from "@/lib/session";
import { useMessages } from "@/i18n";

const ROLES = ["ADMIN", "AUDITOR"] as const;

/**
 * "Webhook targets" (ADR-087 §3): where repositories' webhooks may go. Off
 * until an ADMIN allows public addresses or adds an internal target; the
 * server's own and metadata addresses are refused whatever is set here.
 * AUDITOR can look, only ADMIN changes (audited).
 */
export function WebhooksAdminView() {
  const info = useRequireSession({ roles: [...ROLES] });
  const [settings, setSettings] = useState<WebhookSettings | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const t = useMessages().admin.webhooks;

  const load = useCallback(() => {
    api<WebhookSettings>(WEBHOOK_ADMIN_PATHS.settings).then(setSettings, (err) => setError(messageFor(err)));
  }, []);
  useEffect(() => {
    if (info) load();
  }, [info, load]);

  if (!info) return null;
  const admin = info.user.systemRole === "ADMIN";

  async function run(action: () => Promise<unknown>, done: string): Promise<boolean> {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await action();
      setNotice(done);
      load();
      return true;
    } catch (err) {
      setError(messageFor(err));
      return false;
    } finally {
      setBusy(false);
    }
  }

  function togglePublic(allowPublic: boolean) {
    void run(() => api(WEBHOOK_ADMIN_PATHS.settings, { method: "PUT", body: { allowPublic } }), allowPublic ? t.publicOn : t.publicOff);
  }

  function add(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const formEl = event.currentTarget;
    const form = new FormData(formEl);
    const pattern = String(form.get("pattern") ?? "").trim();
    const body = { pattern, allowHttp: form.get("allowHttp") === "on", note: String(form.get("note") ?? "").trim() };
    void run(() => api(WEBHOOK_ADMIN_PATHS.targets, { method: "POST", body }), t.added(pattern)).then((ok) => ok && formEl.reset());
  }

  function remove(target: WebhookTarget) {
    if (!window.confirm(t.confirmRemove(target.pattern))) return;
    void run(() => api(`${WEBHOOK_ADMIN_PATHS.targets}/${target.id}`, { method: "DELETE" }), t.removed(target.pattern));
  }

  const off = settings !== null && !settings.allowPublic && settings.targets.length === 0;
  return (
    <div className="flex flex-col gap-6">
      {error && <Alert>{error}</Alert>}
      {notice && <Alert kind="success">{notice}</Alert>}
      {off && <Alert kind="warning">{t.off}</Alert>}
      {settings && (
        <Card title={t.allowPublic} description={t.allowPublicHint}>
          <Checkbox
            label={t.allowPublic}
            checked={settings.allowPublic}
            disabled={!admin || busy}
            onChange={(e) => togglePublic(e.currentTarget.checked)}
          />
          <p className="text-xs text-muted">{t.count(settings.webhookCount)}</p>
        </Card>
      )}
      {settings && (
        <Card title={t.targets} description={t.targetsDescription}>
          <ul className="divide-y divide-line-muted rounded-md border border-line text-sm" aria-label={t.targets}>
            {settings.targets.map((target) => (
              <li key={target.id} className="flex flex-wrap items-center gap-3 px-3 py-2">
                <span className="font-mono font-medium">{target.pattern}</span>
                {target.allowHttp && <Label tone="attention">{t.http}</Label>}
                <span className="flex-1 text-xs text-muted">
                  {target.note && <>{target.note} · </>}
                  <RelativeTime value={target.createdAt} />
                </span>
                {admin && (
                  <Button type="button" size="sm" variant="outline-danger" disabled={busy} onClick={() => remove(target)}>
                    {t.remove}
                  </Button>
                )}
              </li>
            ))}
            {settings.targets.length === 0 && <li className="px-3 py-2 text-muted">{t.empty}</li>}
          </ul>
          {admin && (
            <form onSubmit={add} className="grid grid-cols-1 gap-3 sm:grid-cols-2" aria-label={t.add}>
              <Field label={t.pattern} name="pattern" required maxLength={253} spellCheck={false} placeholder={t.patternHint} />
              <Field label={t.note} name="note" maxLength={200} />
              <Checkbox name="allowHttp" label={t.allowHttp} />
              <div className="sm:col-span-2">
                <Button type="submit" disabled={busy}>
                  {t.add}
                </Button>
              </div>
            </form>
          )}
        </Card>
      )}
    </div>
  );
}
