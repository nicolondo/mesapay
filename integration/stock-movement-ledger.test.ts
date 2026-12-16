// Kardex de un insumo (panel «Movimientos» de Insumos): el saldo después de
// cada movimiento, con paginación por cursor y con filtro por tipo, el
// documento de origen y el aislamiento entre comercios. Contra una base real:
// el saldo sale de una sentencia SQL que solo se puede comprobar así.
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import type { StockMovementKind } from "@prisma/client";
import { db } from "../src/lib/db";
import { GET as listMovements } from "../src/app/api/operator/stock/movements/route";
import { applyStockMovement } from "../src/lib/erp/stock";
import { disableInventoryTracking } from "../src/lib/erp/stockTracking";

const scope = vi.hoisted(() => ({ restaurantId: "", denied: false }));
vi.mock("../src/lib/secureApi", () => ({ secureApi: (handler: unknown) => handler }));
vi.mock("../src/lib/erp/access", () => ({
  getErpContext: async () => (scope.denied
    ? { error: "module_disabled", status: 403 }
    : { restaurantId: scope.restaurantId, country: "CO", userId: null }),
  isDenied: (ctx: unknown) => typeof ctx === "object" && ctx !== null && "error" in ctx,
}));
vi.mock("../src/auth", () => ({ auth: async () => ({ user: { id: null, role: "operator" } }) }));

const database = new URL(process.env.DATABASE_URL ?? "postgresql://localhost/invalid");
if (!["127.0.0.1", "localhost"].includes(database.hostname) || !/^\/mesapay_.*(?:test|validation)$/.test(database.pathname)) {
  throw new Error("Isolated local database required");
}

type Row = { id: string; kind: string; qtyBase: number; balanceAfterBase: number | null; document: { type: string; ref: string | null; href: string | null } | null };
type Ledger = { ingredient: { qtyBase: number; name: string }; movements: Row[]; nextCursor?: string };

const tenants: string[] = [];
const get = async (params: Record<string, string>) => {
  const response = await listMovements(new Request(`http://localhost/api/operator/stock/movements?${new URLSearchParams(params)}`));
  return { status: response.status, body: await response.json() };
};
const makeTenant = async (modules = ["inventory", "purchasing", "recipes"]) => {
  const restaurant = await db.restaurant.create({ data: { name: "Kardex validation", slug: `kardex-${randomUUID()}`, enabledModules: modules } });
  tenants.push(restaurant.id);
  return restaurant.id;
};
const move = (restaurantId: string, ingredientId: string, kind: StockMovementKind, qtyBase: number, extra: Record<string, unknown> = {}) =>
  db.$transaction((tx) => applyStockMovement(tx, { restaurantId, ingredientId, kind, qtyBase, totalCostCents: kind === "purchase_in" ? qtyBase * 3 : null, ...extra }));

/** Lo que el saldo debe ser: rehacer el libro desde el saldo de partida, del más viejo al más nuevo. */
async function replay(ingredientId: string, opening: number) {
  const all = await db.stockMovement.findMany({ where: { ingredientId }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
  let running = opening;
  return new Map(all.map((m) => [m.id, (running += m.qtyBase)]));
}

async function readAll(params: Record<string, string>) {
  const rows: Row[] = [];
  let cursor: string | undefined;
  let pages = 0;
  do {
    const { status, body } = await get({ ...params, ...(cursor ? { cursor } : {}) });
    expect(status).toBe(200);
    rows.push(...(body as Ledger).movements);
    cursor = (body as Ledger).nextCursor;
    pages++;
  } while (cursor);
  return { rows, pages };
}

beforeEach(async () => {
  scope.denied = false;
  scope.restaurantId = await makeTenant();
});

afterAll(async () => {
  await db.restaurant.deleteMany({ where: { id: { in: tenants } } });
  await db.$disconnect();
});

describe("kardex de un insumo", () => {
  it("el saldo después de cada movimiento es exacto en todas las páginas, con y sin filtro de tipo", async () => {
    const restaurantId = scope.restaurantId;
    // Saldo de partida sin movimientos (como un insumo con datos viejos): el
    // cálculo hacia atrás desde la existencia actual no depende de él.
    const ingredient = await db.ingredient.create({ data: {
      restaurantId, name: "Harina", measureKind: "mass",
      stockLevel: { create: { restaurantId, qtyBase: 5000, totalValueCents: 15_000 } },
    } });
    await move(restaurantId, ingredient.id, "purchase_in", 20_000);
    for (let index = 0; index < 34; index++) await move(restaurantId, ingredient.id, "sale_consumption", 150 + index);
    await move(restaurantId, ingredient.id, "waste", 700, { wasteReason: "expired" });
    await move(restaurantId, ingredient.id, "adjust_in", 1200);
    await move(restaurantId, ingredient.id, "adjust_out", 300);
    await move(restaurantId, ingredient.id, "count_adjust", -450);
    await move(restaurantId, ingredient.id, "waste", 90, { wasteReason: "spill" });
    const expected = await replay(ingredient.id, 5000);
    const level = await db.stockLevel.findUniqueOrThrow({ where: { ingredientId: ingredient.id } });

    const all = await readAll({ ingredientId: ingredient.id, ledger: "1" });
    expect(all.pages).toBe(2);
    expect(all.rows).toHaveLength(40);
    expect(all.rows[0].balanceAfterBase).toBe(level.qtyBase);
    for (const row of all.rows) expect(row.balanceAfterBase, row.kind).toBe(expected.get(row.id));
    // Del más reciente al más antiguo y sin repetidos.
    expect(new Set(all.rows.map((row) => row.id)).size).toBe(40);

    // Con filtro: solo mermas, y el saldo sigue contando todo lo posterior.
    const waste = await readAll({ ingredientId: ingredient.id, ledger: "1", kind: "waste" });
    expect(waste.rows.map((row) => row.kind)).toEqual(["waste", "waste"]);
    for (const row of waste.rows) expect(row.balanceAfterBase).toBe(expected.get(row.id));

    // Filtro con más de una página: los consumos por venta.
    const sales = await readAll({ ingredientId: ingredient.id, ledger: "1", kind: "sale_consumption" });
    expect(sales.pages).toBe(2);
    expect(sales.rows).toHaveLength(34);
    for (const row of sales.rows) expect(row.balanceAfterBase).toBe(expected.get(row.id));
  });

  it("dice de qué documento viene cada movimiento y enlaza solo a pantallas del comercio", async () => {
    const restaurantId = scope.restaurantId;
    const ingredient = await db.ingredient.create({ data: { restaurantId, name: "Leche", measureKind: "volume" } });
    const count = await db.stockCount.create({ data: { restaurantId } });
    await move(restaurantId, ingredient.id, "adjust_in", 1000);
    await move(restaurantId, ingredient.id, "count_adjust", -100, { stockCountId: count.id });
    const { body } = await get({ ingredientId: ingredient.id, ledger: "1" });
    const [counted, manual] = (body as Ledger).movements;
    expect(counted.document).toMatchObject({ type: "count", href: "/operator/inventario?tab=conteos" });
    expect(manual.document).toBeNull();
    expect((body as Ledger).ingredient).toMatchObject({ name: "Leche", qtyBase: 900 });
  });

  it("al dejar de llevar inventario el libro termina en cero, igual que la existencia", async () => {
    const restaurantId = scope.restaurantId;
    const ingredient = await db.ingredient.create({ data: { restaurantId, name: "Servilletas", measureKind: "count" } });
    await move(restaurantId, ingredient.id, "purchase_in", 40_000);
    await move(restaurantId, ingredient.id, "sale_consumption", 3000);
    const level = await db.stockLevel.findUniqueOrThrow({ where: { ingredientId: ingredient.id } });
    await db.$transaction((tx) => disableInventoryTracking(tx, {
      restaurantId, ingredientId: ingredient.id, createdById: null,
      resetStock: {
        qtyBase: level.qtyBase, totalValueCents: level.totalValueCents, updatedAt: level.updatedAt.toISOString(),
        ingredientUpdatedAt: ingredient.updatedAt.toISOString(), movementCount: 2, measureKind: "count",
      },
    }));
    const { body } = await get({ ingredientId: ingredient.id, ledger: "1" });
    const rows = (body as Ledger).movements;
    expect(rows.map((row) => row.balanceAfterBase)).toEqual([0, 37_000, 40_000]);
  });
});

describe("aislamiento y parámetros", () => {
  it("un comercio no ve el kardex ni los movimientos de un insumo de otro", async () => {
    const other = await makeTenant();
    const foreign = await db.ingredient.create({ data: { restaurantId: other, name: "Secreto ajeno", measureKind: "mass" } });
    await move(other, foreign.id, "purchase_in", 5000);
    const ledger = await get({ ingredientId: foreign.id, ledger: "1" });
    expect(ledger.status).toBe(404);
    expect(JSON.stringify(ledger.body)).not.toContain("Secreto ajeno");
    const list = await get({ ingredientId: foreign.id });
    expect(list.status).toBe(200);
    expect(list.body.movements).toEqual([]);
  });

  it("rechaza parámetros inválidos y respeta el módulo", async () => {
    const invalid: Record<string, string>[] = [{ kind: "robo" }, { ingredientId: "x'; DROP" }, { cursor: "../../" }, { ledger: "1" }, { ledger: "yes", ingredientId: "abcdefghij12" }];
    for (const params of invalid) {
      expect((await get(params)).status, JSON.stringify(params)).toBe(400);
    }
    scope.denied = true;
    expect((await get({})).status).toBe(403);
  });
});
