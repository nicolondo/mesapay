// Libro de comprobantes ordenado por columna, contra PostgreSQL real:
// URL con basura (B1), paginación completa sin repetidos ni huecos con
// empates (I2), conjunto por encima del tope (sin bucles), «Origen» por
// etiqueta (I4) y Excel en el mismo orden que la lista (I3).
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type { LedgerAccountNature, LedgerAccountType } from "@prisma/client";
import { db } from "../src/lib/db";
import { GET as listEntriesRoute } from "../src/app/api/operator/accounting/entries/route";
import { GET as exportEntriesRoute } from "../src/app/api/operator/accounting/entries/export/route";
import { dataRows, xlsxSheets } from "../src/test/exportResponse";

const url = new URL(process.env.DATABASE_URL ?? "postgresql://localhost/invalid");
if (!["127.0.0.1", "localhost"].includes(url.hostname) || !/^\/mesapay_.*(?:validation|test)$/.test(url.pathname)) {
  throw new Error("Isolated local database required");
}

const scope = vi.hoisted(() => ({ restaurantId: "", sortMax: 20_000 }));
vi.mock("../src/lib/secureApi", () => ({ secureApi: (handler: unknown) => handler }));
vi.mock("../src/auth", () => ({ auth: async () => ({ user: { role: "operator" } }) }));
vi.mock("../src/lib/erp/access", () => ({
  getErpContext: async () => ({ restaurantId: scope.restaurantId, country: "CO", userId: "u1" }),
  isDenied: () => false,
}));
// Traducciones reales del catálogo en español (fuera de una petición de Next).
vi.mock("next-intl/server", () => {
  const messages = JSON.parse(readFileSync("messages/es.json", "utf8")) as Record<string, Record<string, string>>;
  return {
    getLocale: async () => "es",
    getTranslations: async (ns: string) => {
      const m = messages[ns] ?? {};
      const fn = (key: string) => m[key] ?? key;
      return Object.assign(fn, { has: (key: string) => key in m });
    },
  };
});
// Tope ajustable para probar el caso «demasiados comprobantes» sin sembrar 20 000.
vi.mock("../src/lib/erp/entriesSort", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/lib/erp/entriesSort")>();
  return {
    ...real,
    get ENTRIES_SORT_MAX() {
      return scope.sortMax;
    },
  };
});

const N = 130;
let restaurantId = "";

type Page = { entries: { id: string; totalCents: number; source: string; memo: string | null }[]; nextCursor: string | null; total: number; sortApplied: boolean };

async function page(qs: string): Promise<Page> {
  const res = await listEntriesRoute(new Request(`http://localhost/api/operator/accounting/entries?${qs}`));
  expect(res.status).toBe(200);
  return (await res.json()) as Page;
}

/** Recorre «Cargar más» devolviendo el cursor TAL CUAL, como la pantalla. */
async function walk(qs: string) {
  const ids: string[] = [];
  const pages: Page[] = [];
  let cursor: string | null = null;
  for (let i = 0; i < 20; i++) {
    const p: Page = await page(cursor ? `${qs}&cursor=${encodeURIComponent(cursor)}` : qs);
    pages.push(p);
    ids.push(...p.entries.map((e) => e.id));
    if (!p.nextCursor) return { ids, pages };
    cursor = p.nextCursor;
  }
  throw new Error("pagination_loop");
}

beforeAll(async () => {
  const tenant = await db.restaurant.create({
    data: { name: "Orden comprobantes", slug: `sort-entries-${randomUUID()}`, enabledModules: ["accounting"], businessDayCutoffHour: 0 },
  });
  restaurantId = scope.restaurantId = tenant.id;
  const account = (code: string, name: string, type: LedgerAccountType, nature: LedgerAccountNature) =>
    db.ledgerAccount.create({
      data: { restaurantId, code, name, type, nature, level: 4, parentCode: code.slice(0, 4), postable: true, active: true },
    });
  const caja = await account("110505", "Caja general", "activo", "debito");
  const gasto = await account("519505", "Gastos diversos", "gasto", "debito");
  const sources = ["manual", "sale", "expense"];
  const thirds = ["Ópticas Andinas", "obras y Montajes", "Ñame del Caribe", null];
  // Totales en decenas de miles con muchos empates (7 valores para 130 asientos).
  for (let i = 0; i < N; i++) {
    const amount = (25_000 + (i % 7) * 10_000) * 100;
    await db.journalEntry.create({
      data: {
        restaurantId,
        date: new Date(Date.UTC(2026, 9, 1 + (i % 28), 12)),
        voucherNumber: i % 5 === 0 ? null : i + 1,
        source: sources[i % 3]!,
        memo: `Asiento ${i % 3 === 0 ? "café" : "operación"} ${i}`,
        thirdPartyName: thirds[i % 4],
        status: "posted",
        lines: {
          create: [
            { accountId: gasto.id, accountCode: "519505", debitCents: amount, creditCents: 0 },
            { accountId: caja.id, accountCode: "110505", debitCents: 0, creditCents: amount },
          ],
        },
      },
    });
  }
});

beforeEach(() => {
  scope.sortMax = 20_000;
});

afterAll(async () => {
  if (restaurantId) {
    await db.journalEntry.deleteMany({ where: { restaurantId } });
    await db.restaurant.delete({ where: { id: restaurantId } });
  }
  await db.$disconnect();
});

const RANGE = "desde=2026-10-01&hasta=2026-10-31&limit=50";

describe("GET /api/operator/accounting/entries con orden", () => {
  it("B1: `dir` inválido o vacío y `sort` desconocido → 200, sin error", async () => {
    const book = await page(RANGE);
    for (const qs of ["sort=date&dir=invalid", "sort=total&dir=UP", "sort=memo&dir=", "sort=nope&dir=desc", "sort=&dir="]) {
      const p = await page(`${RANGE}&${qs}`);
      expect(p.total).toBe(N);
      if (qs.startsWith("sort=nope") || qs.startsWith("sort=&")) {
        // Columna desconocida → orden del libro.
        expect(p.entries.map((e) => e.id)).toEqual(book.entries.map((e) => e.id));
      }
    }
  });

  it("I2: total desc con empates recorre las 130 filas, en orden, sin repetidos ni huecos", async () => {
    for (const dir of ["desc", "asc"] as const) {
      const { ids, pages } = await walk(`${RANGE}&sort=total&dir=${dir}`);
      expect(pages.length).toBe(Math.ceil(N / 50));
      expect(new Set(ids).size).toBe(N);
      const totals = pages.flatMap((p) => p.entries.map((e) => e.totalCents));
      const sorted = [...totals].sort((a, b) => (dir === "desc" ? b - a : a - b));
      expect(totals).toEqual(sorted);
      expect(pages.every((p) => p.sortApplied)).toBe(true);
    }
  });

  it("I2: con más comprobantes que el tope, va en el orden del libro, lo dice y pagina sin bucle", async () => {
    scope.sortMax = 40;
    const { ids, pages } = await walk(`${RANGE}&sort=total&dir=desc`);
    expect(new Set(ids).size).toBe(N);
    expect(pages[0]!.sortApplied).toBe(false);
    const book = await walk(RANGE);
    expect(ids).toEqual(book.ids);
  });

  it("I4: «Origen» por la etiqueta en español, no por la clave interna", async () => {
    const { pages } = await walk(`${RANGE}&sort=source&dir=asc`);
    const labels = JSON.parse(readFileSync("messages/es.json", "utf8")) as Record<string, Record<string, string>>;
    const label = (s: string) => (s === "manual" ? labels.opComprobantes!.jSource_manual! : labels.opErp![`jSource_${s}`] ?? s);
    const seen = pages.flatMap((p) => p.entries.map((e) => label(e.source)));
    const collator = new Intl.Collator("es", { sensitivity: "base" });
    expect(seen).toEqual([...seen].sort(collator.compare));
  });

  it("I3: el Excel sale en el mismo orden que la lista", async () => {
    const list = await walk(`${RANGE}&sort=total&dir=desc`);
    const res = await exportEntriesRoute(
      new Request("http://localhost/api/operator/accounting/entries/export?desde=2026-10-01&hasta=2026-10-31&sort=total&dir=desc&format=xlsx"),
    );
    expect(res.status).toBe(200);
    const [sheet] = await xlsxSheets(res);
    // Cada comprobante ocupa sus líneas y un subtotal; la glosa (4.ª columna) identifica al asiento.
    const memos = dataRows(sheet!)
      .map((r) => r[3])
      .filter((m): m is string => typeof m === "string" && m.startsWith("Asiento "))
      .filter((m, i, all) => i === 0 || m !== all[i - 1]);
    const byId = new Map(list.pages.flatMap((p) => p.entries).map((e) => [e.id, e.memo]));
    expect(memos).toEqual(list.ids.map((id) => byId.get(id)));
  });
});
