import { cleanup, render, screen, within } from "@testing-library/react";
import type { Repository } from "@tayyar/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mockApi } from "@/test-utils";
import { shortUrl, Webhooks } from "./webhooks";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const repo = { fullName: "ayse/demo", defaultBranch: "main", isArchived: false } as Repository;
const now = new Date().toISOString();
const hook = (id: string, over: object = {}) => ({
  id: `00000000-0000-7000-8000-00000000000${id}`,
  url: "https://chat.example.com/hooks/abcdefghijklmnopqrstuvwxyz0123456789?token=GIZLI",
  events: ["push", "issues"],
  active: true,
  secretSet: true,
  lastDelivery: null,
  failing: false,
  createdAt: now,
  updatedAt: now,
  ...over,
});

/** Repository settings → Webhooks (ADR-087 §13). */
describe("Webhooks", () => {
  it("lists webhooks with their state and last delivery, without the query string", async () => {
    mockApi({
      "GET /api/v1/repos/ayse/demo/hooks": {
        status: 200,
        body: [
          hook("1", { lastDelivery: { status: "SUCCEEDED", responseStatus: 200, at: now } }),
          hook("2", { url: "http://jenkins.corp:8080/tayyar", events: ["push"], failing: true, lastDelivery: { status: "FAILED", responseStatus: 500, at: now } }),
          hook("3", { active: false }),
        ],
      },
    });
    render(<Webhooks repo={repo} />);
    const first = await screen.findByTestId("webhook-00000000-0000-7000-8000-000000000001");
    expect(first.getAttribute("href")).toBe("/ayse/demo/settings/hooks/00000000-0000-7000-8000-000000000001");
    expect(first.textContent).not.toContain("GIZLI");
    expect(within(first).getByText("Etkin")).toBeTruthy();
    expect(first.textContent).toContain("Push (dal ve etiket değişiklikleri), Issue'lar");
    expect(first.textContent).toContain("200");
    expect(within(screen.getByTestId("webhook-00000000-0000-7000-8000-000000000002")).getByText("Hata veriyor")).toBeTruthy();
    const off = screen.getByTestId("webhook-00000000-0000-7000-8000-000000000003");
    expect(within(off).getByText("Kapalı")).toBeTruthy();
    expect(off.textContent).toContain("henüz teslimat yok");
    expect(screen.getByRole("link", { name: "Webhook ekle" }).getAttribute("href")).toBe("/ayse/demo/settings/hooks/new");
  });

  it("hides the add button at the limit", async () => {
    mockApi({ "GET /api/v1/repos/ayse/demo/hooks": { status: 200, body: Array.from({ length: 20 }, (_, i) => hook(String(i % 10), { id: `00000000-0000-7000-8000-0000000000${String(i).padStart(2, "0")}` })) } });
    render(<Webhooks repo={repo} />);
    expect(await screen.findByText("Bir repoya en çok 20 webhook eklenebilir.")).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Webhook ekle" })).toBeNull();
  });

  it("shortens URLs to host and the start of the path", () => {
    expect(shortUrl("https://hooks.slack.example/services/T000/B000/XXXXXXXXXXXXXXXXXXXXXXXX")).toBe("https://hooks.slack.example/services/T000/B000/XXXX…");
    expect(shortUrl("http://10.1.2.3:8080/?a=1")).toBe("http://10.1.2.3:8080…");
    expect(shortUrl("https://a.example/")).toBe("https://a.example");
  });
});
