import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { Repository } from "@tayyar/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mockApi } from "@/test-utils";
import { NewWebhook, WebhookDetail } from "./webhook-pages";

const push = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ push, replace: vi.fn() }), useParams: () => ({ namespace: "ayse", repo: "demo", id: ID }), usePathname: () => "/ayse/demo/settings" }));
vi.mock("../../repo-header", () => ({ RepoHeader: () => null }));
vi.mock("../../use-repo", () => ({ useRepo: () => ({ repo: { fullName: "ayse/demo", defaultBranch: "main" } as Repository, failure: null }) }));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  push.mockReset();
});

const ID = "00000000-0000-7000-8000-000000000001";
const BASE = "/api/v1/repos/ayse/demo/hooks";
const now = new Date().toISOString();
const hook = { id: ID, url: "https://chat.example.com/hooks/x", events: ["push"], active: true, secretSet: true, lastDelivery: null, failing: false, createdAt: now, updatedAt: now };
const delivery = (id: string, over: object = {}) => ({
  id,
  event: "push",
  action: "updated",
  status: "FAILED",
  attempts: 6,
  responseStatus: 500,
  durationMs: 12,
  errorCode: "http_status",
  redeliveryOf: null,
  createdAt: now,
  finishedAt: now,
  nextAttemptAt: null,
  ...over,
});
const D1 = "00000000-0000-7000-8000-0000000000d1";
const D2 = "00000000-0000-7000-8000-0000000000d2";

describe("NewWebhook", () => {
  it("checks the form, creates the webhook and shows the secret once", async () => {
    const calls = mockApi({ [`POST ${BASE}`]: { status: 201, body: { webhook: hook, secret: "S".repeat(43) } } });
    render(<NewWebhook />);
    const form = screen.getByRole("form", { name: "Webhook'u ekle" });
    fireEvent.change(within(form).getByLabelText("Adres (URL)"), { target: { value: "https://chat.example.com/hooks/x" } });
    fireEvent.click(within(form).getByLabelText("Push (dal ve etiket değişiklikleri)"));
    fireEvent.submit(form);
    expect((await screen.findByRole("alert")).textContent).toContain("En az bir olay seçin.");
    fireEvent.click(within(form).getByLabelText("Push (dal ve etiket değişiklikleri)"));
    fireEvent.click(within(form).getByLabelText("Issue'lar"));
    fireEvent.submit(form);
    expect((await screen.findByTestId("one-time-secret")).textContent).toBe("S".repeat(43));
    expect(calls.at(-1)).toMatchObject({ method: "POST", url: BASE, body: { url: "https://chat.example.com/hooks/x", events: ["push", "issues"], active: true } });
    expect(screen.getByRole("link", { name: "Kopyaladım, gizle" }).getAttribute("href")).toBe(`/ayse/demo/settings/hooks/${ID}`);
    expect(screen.queryByRole("form", { name: "Webhook'u ekle" })).toBeNull();
  });

  it("shows the API's reason when the administrator allowed nothing", async () => {
    mockApi({ [`POST ${BASE}`]: { status: 409, body: { message: "webhooks_disabled" } } });
    render(<NewWebhook />);
    const form = screen.getByRole("form", { name: "Webhook'u ekle" });
    fireEvent.change(within(form).getByLabelText("Adres (URL)"), { target: { value: "https://chat.example.com/x" } });
    fireEvent.submit(form);
    expect((await screen.findByRole("alert")).textContent).toContain("Webhook'lar kapalı");
  });
});

describe("WebhookDetail", () => {
  it("shows deliveries, opens one with request and response, and redelivers", async () => {
    const calls = mockApi({
      [`GET ${BASE}/${ID}`]: { status: 200, body: hook },
      [`GET ${BASE}/${ID}/deliveries`]: { status: 200, body: { items: [delivery(D1), delivery(D2, { status: "SUCCEEDED", event: "ping", action: null, attempts: 1, responseStatus: 200, errorCode: null })], nextCursor: null } },
      [`GET ${BASE}/${ID}/deliveries/${D1}`]: {
        status: 200,
        body: { ...delivery(D1), requestHeaders: { "x-tayyar-event": "push" }, requestBody: '{"event":"push","ref":"refs/heads/main"}', responseHeaders: { "content-type": "text/plain" }, responseBody: "nope" },
      },
      [`POST ${BASE}/${ID}/deliveries/${D1}/redeliver`]: { status: 202, body: delivery("00000000-0000-7000-8000-0000000000d3", { status: "PENDING", redeliveryOf: D1 }) },
    });
    render(<WebhookDetail />);
    const failed = await screen.findByTestId(`delivery-${D1}`);
    expect(failed.textContent).toContain("push.updated");
    expect(failed.textContent).toContain("500");
    expect(failed.textContent).toContain("6 deneme");
    fireEvent.click(within(failed).getByRole("button", { expanded: false }));
    expect(await within(failed).findByText(/"ref": "refs\/heads\/main"/)).toBeTruthy();
    expect(within(failed).getByText("nope")).toBeTruthy();
    fireEvent.click(within(failed).getByRole("button", { name: "Tekrar gönder" }));
    expect(await screen.findByText("Aynı olay yeniden kuyruğa alındı.")).toBeTruthy();
    expect(calls.some((c) => c.method === "POST" && c.url === `${BASE}/${ID}/deliveries/${D1}/redeliver`)).toBe(true);
  });

  it("regenerates the secret after a confirmation and shows it once", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    mockApi({
      [`GET ${BASE}/${ID}`]: { status: 200, body: hook },
      [`GET ${BASE}/${ID}/deliveries`]: { status: 200, body: { items: [], nextCursor: null } },
      [`POST ${BASE}/${ID}/secret`]: { status: 200, body: { webhook: hook, secret: "N".repeat(43) } },
    });
    render(<WebhookDetail />);
    fireEvent.click(await screen.findByRole("button", { name: "Sırrı yenile" }));
    expect((await screen.findByTestId("one-time-secret")).textContent).toBe("N".repeat(43));
    fireEvent.click(screen.getByRole("button", { name: "Kopyaladım, gizle" }));
    expect(screen.queryByTestId("one-time-secret")).toBeNull();
  });
});
