import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionProvider } from "@/lib/session";
import { mockApi, sessionInfo } from "@/test-utils";
import { WebhooksAdminView } from "./webhooks-admin-view";

vi.mock("next/navigation", () => ({ useRouter: () => ({ replace: vi.fn() }), usePathname: () => "/admin/webhooks" }));
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const now = new Date().toISOString();
const target = { id: "01a23d11-29bf-7198-a68b-000000000001", pattern: "*.corp.example", kind: "suffix", allowHttp: true, note: "iç CI", createdAt: now };
const wrap = () => render(<SessionProvider><WebhooksAdminView /></SessionProvider>);

/** Administration → Webhook targets (ADR-087 §3). */
describe("WebhooksAdminView", () => {
  it("warns while everything is off; ADMIN turns public addresses on and adds a target", async () => {
    let allowPublic = false;
    const calls = mockApi({
      "GET /api/v1/auth/session": { status: 200, body: sessionInfo({ role: "ADMIN", mfaEnabled: true }) },
      "GET /api/v1/admin/webhooks/settings": () => ({ status: 200, body: { allowPublic, targets: [], webhookCount: 0 } }),
      "PUT /api/v1/admin/webhooks/settings": (c) => {
        allowPublic = (c.body as { allowPublic: boolean }).allowPublic;
        return { status: 200, body: { allowPublic, targets: [], webhookCount: 0 } };
      },
      "POST /api/v1/admin/webhooks/targets": { status: 400, body: { message: "webhook_target_invalid" } },
    });
    wrap();
    expect((await screen.findByText(/Webhook'lar kapalı/)).textContent).toContain("Hiçbir repo webhook ekleyemez");
    fireEvent.click(screen.getByLabelText("Herkese açık adreslere izin ver (yalnızca HTTPS)", { selector: "input" }));
    expect(await screen.findByText("Herkese açık adreslere izin verildi.")).toBeTruthy();
    expect(calls.find((c) => c.method === "PUT")?.body).toEqual({ allowPublic: true });
    const form = screen.getByRole("form", { name: "Hedef ekle" });
    fireEvent.change(within(form).getByLabelText("Hedef"), { target: { value: "127.0.0.1" } });
    fireEvent.submit(form);
    expect((await screen.findByRole("alert")).textContent).toContain("Hedef geçersiz");
  });

  it("AUDITOR sees the list but cannot change it", async () => {
    mockApi({
      "GET /api/v1/auth/session": { status: 200, body: sessionInfo({ role: "AUDITOR", mfaEnabled: true }) },
      "GET /api/v1/admin/webhooks/settings": { status: 200, body: { allowPublic: true, targets: [target], webhookCount: 3 } },
    });
    wrap();
    expect(await screen.findByText("*.corp.example")).toBeTruthy();
    expect(screen.getByText("HTTP")).toBeTruthy();
    expect(screen.getByText("Tüm repolarda 3 webhook var.")).toBeTruthy();
    expect((screen.getByLabelText("Herkese açık adreslere izin ver (yalnızca HTTPS)", { selector: "input" }) as HTMLInputElement).disabled).toBe(true);
    expect(screen.queryByRole("form", { name: "Hedef ekle" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Kaldır" })).toBeNull();
  });
});
