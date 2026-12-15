import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { db } from "../src/lib/db";
import { GET as listEntries } from "../src/app/api/operator/accounting/entries/route";
import { listEntries as listEntriesLib } from "../src/lib/erp/journalQuery";

const scope = vi.hoisted(() => ({ restaurantId: "" }));
vi.mock("../src/lib/secureApi", () => ({ secureApi: (handler: unknown) => handler }));
vi.mock("../src/auth", () => ({ auth: async () => ({ user: { role: "operator" } }) }));
vi.mock("../src/lib/erp/access", () => ({
  getErpContext: async () => ({ restaurantId: scope.restaurantId, country: "CO", userId: "u1" }),
  isDenied: () => false,
}));

const database = new URL(process.env.DATABASE_URL ?? "postgresql://localhost/invalid");
if (
  !["localhost", "127.0.0.1"].includes(database.hostname) ||
  database.pathname !== "/mesapay_contaborden_validation"
) {
  throw new Error("DATABASE_URL must be mesapay_contaborden_validation on localhost");
}

let restaurantId = "";

async function seedEntry(
  date: string,
  memo: string,
  voucher: number,
  thirdParty: string,
  accountIds: { gasto: string; caja: string },
): Promise<string> {
  const entry = await db.journalEntry.create({
    data: {
      restaurantId,
      date: new Date(`${date}T12:00:00.000Z`),
      voucherNumber: voucher,
      source: "manual",
      memo,
      thirdPartyName: thirdParty,
      status: "posted",
      lines: {
        create: [
          {
            accountId: accountIds.gasto,
            accountCode: "519505",
            debitCents: 10_000,
            creditCents: 0,
          },
          {
            accountId: accountIds.caja,
            accountCode: "110505",
            debitCents: 0,
            creditCents: 10_000,
          },
        ],
      },
    },
  });
  return entry.id;
}

beforeAll(async () => {
  const tenant = await db.restaurant.create({
    data: {
      name: "Sort comprobantes",
      slug: `sort-entries-${randomUUID()}`,
      enabledModules: ["accounting"],
      businessDayCutoffHour: 0,
    },
  });
  restaurantId = scope.restaurantId = tenant.id;
  const caja = await db.ledgerAccount.create({
    data: {
      restaurantId,
      code: "110505",
      name: "Caja",
      type: "activo",
      nature: "debito",
      level: 4,
      parentCode: "1105",
      postable: true,
      active: true,
    },
  });
  const gasto = await db.ledgerAccount.create({
    data: {
      restaurantId,
      code: "519505",
      name: "Gasto",
      type: "gasto",
      nature: "debito",
      level: 4,
      parentCode: "5195",
      postable: true,
      active: true,
    },
  });
  const ids = { caja: caja.id, gasto: gasto.id };
  await Promise.all([
    seedEntry("2026-10-03", "Charlie", 3, "Zeta SA", ids),
    seedEntry("2026-10-01", "Alpha", 1, "Alfa SA", ids),
    seedEntry("2026-10-02", "Bravo", 2, "Beta SA", ids),
  ]);
});

afterAll(async () => {
  if (restaurantId) {
    await db.journalEntry.deleteMany({ where: { restaurantId } });
    await db.restaurant.delete({ where: { id: restaurantId } });
  }
  await db.$disconnect();
});

describe("libro de comprobantes — orden en servidor", () => {
  it("fecha asc por Prisma sin repetir entre páginas", async () => {
    const base = { desde: "2026-10-01", hasta: "2026-10-31", limit: 2, sort: { column: "date" as const, dir: "asc" as const } };
    const p1 = await listEntriesLib(restaurantId, { ...base, offset: 0 });
    const p2 = await listEntriesLib(restaurantId, { ...base, offset: 2 });
    expect(p1.entries.map((e) => e.memo)).toEqual(["Alpha", "Bravo"]);
    expect(p2.entries.map((e) => e.memo)).toEqual(["Charlie"]);
    const ids = [...p1.entries, ...p2.entries].map((e) => e.id);
    expect(new Set(ids).size).toBe(3);
  });

  it("API: memo desc respeta filtros de fecha", async () => {
    const res = await listEntries(
      new Request(
        "http://localhost/api/operator/accounting/entries?desde=2026-10-01&hasta=2026-10-31&sort=memo&dir=desc&limit=10&offset=0",
      ),
    );
    expect(res.status).toBe(200);
    const j = (await res.json()) as { entries: { memo: string | null }[] };
    expect(j.entries.map((e) => e.memo)).toEqual(["Charlie", "Bravo", "Alpha"]);
  });
});