import { afterEach, expect, it, vi } from "vitest";
import { POST } from "./route";

const m = vi.hoisted(() => ({ review: vi.fn(), backups: vi.fn(async () => ({ created: 2 })) }));
vi.mock("@/lib/secureApi", () => ({ secureApi: (fn: unknown) => fn }));
vi.mock("@/lib/backups", () => ({ runDailyBackups: m.backups }));
vi.mock("@/lib/ai/models/review", () => ({ reviewModels: m.review }));
afterEach(() => { vi.unstubAllEnvs(); });

it("protege la revisión y aísla las copias de una caída del catálogo", async () => {
  vi.stubEnv("CRON_SECRET", "test");
  expect((await POST(new Request("http://localhost"))).status).toBe(401);
  expect(m.review).not.toHaveBeenCalled();
  m.review.mockRejectedValueOnce(new Error("offline"));
  const res = await POST(new Request("http://localhost", { headers: { "x-cron-secret": "test" } }));
  expect(await res.json()).toEqual({ ok: true, created: 2, aiModels: { checked: 0, failed: 1 } });
  expect(m.review).toHaveBeenCalledOnce();
});
