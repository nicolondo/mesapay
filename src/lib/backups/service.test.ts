import { expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  page: vi.fn(),
  recent: vi.fn(),
  write: vi.fn(),
  purge: vi.fn(async () => ({ count: 3 })),
}));
vi.mock("./storage", () => ({ writeBackup: m.write }));
vi.mock("@/lib/db", () => ({
  db: {
    restaurant: { findMany: m.page },
    restaurantBackup: { findFirst: m.recent, deleteMany: m.purge },
    $transaction: async (fn: (tx: object) => unknown) => fn({}),
  },
}));
import { runDailyBackups } from "./service";

it("continues across pages after a tenant fails and still purges expired backups", async () => {
  const now = new Date();
  const page = Array.from({ length: 100 }, (_, i) => ({ id: String(i).padStart(3, "0"), createdAt: now }));
  m.page.mockResolvedValueOnce(page).mockResolvedValueOnce([{ id: "100", createdAt: now }]);
  m.recent.mockResolvedValueOnce({ id: "exists" }).mockResolvedValue(null);
  m.write.mockRejectedValueOnce(new Error("unavailable")).mockResolvedValue({ id: "saved" });
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    expect(await runDailyBackups(now)).toEqual({ restaurants: 101, skipped: 1, failed: 1, created: 99, purged: 3 });
    expect(log).toHaveBeenCalledWith("backup_auto_failed", { restaurantId: "001", error: "unavailable" });
    expect(m.page.mock.calls[1][0].where.OR).toContainEqual({ createdAt: now, id: { gt: "099" } });
    expect(m.write).toHaveBeenLastCalledWith({}, { restaurantId: "100", kind: "auto" });
    expect(m.recent.mock.calls[0][0].select).toEqual({ id: true });
    expect(m.purge).toHaveBeenCalledWith({ where: { expiresAt: { lt: now } } });
  } finally {
    log.mockRestore();
  }
});
