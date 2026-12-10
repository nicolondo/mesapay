// Acciones masivas de Insumos que este cambio agrega: aplicar un impuesto de
// compra a varios, y archivar/recuperar varios. Lo que se prueba acá es lo
// que NO se puede comprobar en la pantalla: permisos, aislamiento entre
// comercios, ids ajenos o inexistentes, el tope de la petición y la auditoría.
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { db } from "../src/lib/db";
import { POST as bulkIngredients } from "../src/app/api/operator/ingredients/bulk/route";
import { lockStock } from "../src/lib/orderLock";

const scope = vi.hoisted(() => ({ restaurantId: "", denied: false, country: "CO", failAudit: false }));
vi.mock("../src/lib/secureApi", () => ({ secureApi: (handler: unknown) => handler }));
vi.mock("../src/lib/erp/access", () => ({
  getErpContext: async () => (scope.denied
    ? { error: "module_disabled", status: 403 }
    : { restaurantId: scope.restaurantId, country: scope.country, userId: "bulk-tax-actor" }),
  isDenied: (ctx: unknown) => typeof ctx === "object" && ctx !== null && "error" in ctx,
}));
vi.mock("../src/auth", () => ({ auth: async () => ({ user: { id: "bulk-tax-actor", email: "bulk-tax@example.invalid", role: "operator" } }) }));
vi.mock("../src/lib/auditLog", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/auditLog")>();
  return {
    ...actual,
    recordAuditEvent: async (...args: Parameters<typeof actual.recordAuditEvent>) => {
      if (scope.failAudit) throw new Error("audit_down");
      return actual.recordAuditEvent(...args);
    },
  };
});

const database = new URL(process.env.DATABASE_URL ?? "postgresql://localhost/invalid");
if (!["127.0.0.1", "localhost"].includes(database.hostname) || !/^\/mesapay_.*(?:test|validation)$/.test(database.pathname)) {
  throw new Error("Isolated local database required");
}

const tenants: string[] = [];
const bulk = (payload: unknown) => bulkIngredients(new Request("http://localhost/api/operator/ingredients/bulk", {
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload),
}));
const makeTenant = async () => {
  const restaurant = await db.restaurant.create({ data: {
    name: "Bulk tax validation", slug: `bulk-tax-${randomUUID()}`,
    enabledModules: ["inventory", "purchasing", "recipes"],
  } });
  tenants.push(restaurant.id);
  return restaurant.id;
};
const makeIngredient = async (restaurantId: string, data: Record<string, unknown> = {}) =>
  db.ingredient.create({ data: { restaurantId, name: `Insumo ${randomUUID()}`, measureKind: "mass", ...data } });
const read = (id: string) => db.ingredient.findUniqueOrThrow({
  where: { id },
  select: { purchaseTaxIvaPct: true, purchaseTaxInc: true, active: true },
});

beforeEach(async () => {
  scope.denied = false;
  scope.country = "CO";
  scope.restaurantId = await makeTenant();
});

afterAll(async () => {
  await db.auditEvent.deleteMany({ where: { restaurantId: { in: tenants } } });
  await db.restaurant.deleteMany({ where: { id: { in: tenants } } });
  await db.$disconnect();
});

describe("acción masiva «aplicar impuesto»", () => {
  it("aplica IVA + consumo a los seleccionados y deja constancia", async () => {
    const a = await makeIngredient(scope.restaurantId);
    const b = await makeIngredient(scope.restaurantId, { purchaseTaxIvaPct: 5 });
    const response = await bulk({ action: "tax", ids: [a.id, b.id], purchaseTaxIvaPct: 19, purchaseTaxInc: true });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ updated: 2, skipped: 0 });
    expect(await read(a.id)).toMatchObject({ purchaseTaxIvaPct: 19, purchaseTaxInc: true });
    expect(await read(b.id)).toMatchObject({ purchaseTaxIvaPct: 19, purchaseTaxInc: true });
    const audit = await db.auditEvent.findMany({ where: { restaurantId: scope.restaurantId, kind: "ingredient.purchase_tax.update" } });
    expect(audit).toHaveLength(2);
    expect(audit[0].diff).toMatchObject({ after: { purchaseTaxIvaPct: 19, purchaseTaxInc: true } });
  });

  it("«quitar» deja las dos columnas en «sin definir», sin violar el CHECK", async () => {
    const a = await makeIngredient(scope.restaurantId, { purchaseTaxIvaPct: 19, purchaseTaxInc: true });
    expect((await bulk({ action: "tax", ids: [a.id], purchaseTaxIvaPct: null })).status).toBe(200);
    expect(await read(a.id)).toMatchObject({ purchaseTaxIvaPct: null, purchaseTaxInc: false });
  });

  it("«sin impuesto» (0) se guarda y NO es lo mismo que quitarlo", async () => {
    const a = await makeIngredient(scope.restaurantId, { purchaseTaxIvaPct: 19 });
    expect((await bulk({ action: "tax", ids: [a.id], purchaseTaxIvaPct: 0, purchaseTaxInc: false })).status).toBe(200);
    expect(await read(a.id)).toMatchObject({ purchaseTaxIvaPct: 0, purchaseTaxInc: false });
  });

  it("solo cuenta como cambiado lo que de verdad cambió", async () => {
    const same = await makeIngredient(scope.restaurantId, { purchaseTaxIvaPct: 19, purchaseTaxInc: false });
    const other = await makeIngredient(scope.restaurantId);
    const j = await (await bulk({ action: "tax", ids: [same.id, other.id], purchaseTaxIvaPct: 19 })).json();
    expect(j.updated).toBe(1);
    expect(j.changedIds).toEqual([same.id, other.id].filter((id) => id === other.id));
  });

  it("NUNCA toca insumos de otro comercio, aunque manden sus ids", async () => {
    const otherTenant = await makeTenant();
    const foreign = await makeIngredient(otherTenant, { purchaseTaxIvaPct: 5 });
    const mine = await makeIngredient(scope.restaurantId);
    const j = await (await bulk({ action: "tax", ids: [mine.id, foreign.id], purchaseTaxIvaPct: 19 })).json();
    expect(j.changedIds).toEqual([mine.id]);
    expect(await read(foreign.id)).toMatchObject({ purchaseTaxIvaPct: 5 });
  });

  it("ids inexistentes: no revienta; sin ninguno propio responde 404", async () => {
    const mine = await makeIngredient(scope.restaurantId);
    const mixed = await (await bulk({ action: "tax", ids: [mine.id, "no-existe"], purchaseTaxIvaPct: 19 })).json();
    expect(mixed.changedIds).toEqual([mine.id]);
    expect((await bulk({ action: "tax", ids: ["no-existe"], purchaseTaxIvaPct: 19 })).status).toBe(404);
  });

  it("rechaza un cuerpo inválido: tarifa fuera de rango, sin ids o más del tope", async () => {
    const mine = await makeIngredient(scope.restaurantId);
    expect((await bulk({ action: "tax", ids: [mine.id], purchaseTaxIvaPct: 101 })).status).toBe(400);
    expect((await bulk({ action: "tax", ids: [mine.id], purchaseTaxIvaPct: 19.5 })).status).toBe(400);
    expect((await bulk({ action: "tax", ids: [], purchaseTaxIvaPct: 19 })).status).toBe(400);
    expect((await bulk({ action: "tax", ids: Array.from({ length: 1001 }, () => mine.id), purchaseTaxIvaPct: 19 })).status).toBe(400);
    // Pedir solo el consumo sin decir la tarifa dejaría la fila contradictoria.
    expect((await bulk({ action: "tax", ids: [mine.id], purchaseTaxInc: true })).status).toBe(400);
  });

  it("H7: solo las tarifas del PAÍS del comercio", async () => {
    const mine = await makeIngredient(scope.restaurantId, { purchaseTaxIvaPct: 5 });
    // 17 % no existe en Colombia: 400 y la fila intacta.
    expect((await bulk({ action: "tax", ids: [mine.id], purchaseTaxIvaPct: 17 })).status).toBe(400);
    expect(await read(mine.id)).toMatchObject({ purchaseTaxIvaPct: 5 });
    // 8 % tampoco (es de México), pero sí con un comercio mexicano.
    expect((await bulk({ action: "tax", ids: [mine.id], purchaseTaxIvaPct: 8 })).status).toBe(400);
    scope.country = "MX";
    expect((await bulk({ action: "tax", ids: [mine.id], purchaseTaxIvaPct: 8 })).status).toBe(200);
    expect(await read(mine.id)).toMatchObject({ purchaseTaxIvaPct: 8 });
  });

  it("H7: IVA nulo con consumo verdadero se rechaza y NO borra nada", async () => {
    const mine = await makeIngredient(scope.restaurantId, { purchaseTaxIvaPct: 19, purchaseTaxInc: true });
    expect((await bulk({ action: "tax", ids: [mine.id], purchaseTaxIvaPct: null, purchaseTaxInc: true })).status).toBe(400);
    expect(await read(mine.id)).toMatchObject({ purchaseTaxIvaPct: 19, purchaseTaxInc: true });
  });

  it("«solo consumo» (0 + verdadero) es un estado válido y distinto", async () => {
    const mine = await makeIngredient(scope.restaurantId);
    expect((await bulk({ action: "tax", ids: [mine.id], purchaseTaxIvaPct: 0, purchaseTaxInc: true })).status).toBe(200);
    expect(await read(mine.id)).toMatchObject({ purchaseTaxIvaPct: 0, purchaseTaxInc: true });
  });

  it("H12: la respuesta dice solicitados, cambiados, sin cambio y omitidos", async () => {
    const cambia = await makeIngredient(scope.restaurantId);
    const igual = await makeIngredient(scope.restaurantId, { purchaseTaxIvaPct: 19 });
    const ajeno = await makeIngredient(await makeTenant());
    const j = await (await bulk({
      action: "tax",
      ids: [cambia.id, igual.id, ajeno.id, "no-existe", cambia.id],
      purchaseTaxIvaPct: 19,
    })).json();
    expect(j).toMatchObject({ requested: 4, updated: 1, unchanged: 1, skipped: 2 });
    expect(j.changedIds).toEqual([cambia.id]);
  });

  it("H10 · hallazgo 5: dos peticiones CONCURRENTES encadenan sus eventos", async () => {
    const mine = await makeIngredient(scope.restaurantId);
    // De verdad a la vez: sin esperar la primera. Con la lectura fuera de la
    // transacción, las dos leían NULL y guardaban «venía de NULL».
    await Promise.all([
      bulk({ action: "tax", ids: [mine.id], purchaseTaxIvaPct: 19 }),
      bulk({ action: "tax", ids: [mine.id], purchaseTaxIvaPct: 5 }),
    ]);
    const audit = await db.auditEvent.findMany({
      where: { restaurantId: scope.restaurantId, kind: "ingredient.purchase_tax.update" },
      orderBy: [{ occurredAt: "asc" }, { id: "asc" }],
    });
    expect(audit).toHaveLength(2);
    const diffs = audit.map((a) => a.diff as { before: { purchaseTaxIvaPct: number | null }; after: { purchaseTaxIvaPct: number | null } });
    // Encadenados: el «antes» del segundo es el «después» del primero, en el
    // orden que resulte. Nunca los dos partiendo de NULL.
    expect(diffs[1].before.purchaseTaxIvaPct).toBe(diffs[0].after.purchaseTaxIvaPct);
    expect(diffs[0].before.purchaseTaxIvaPct).toBeNull();
    const final = await read(mine.id);
    expect(final.purchaseTaxIvaPct).toBe(diffs[1].after.purchaseTaxIvaPct);
  });

  it("H10: si falla la auditoría, no queda el cambio a medias", async () => {
    const mine = await makeIngredient(scope.restaurantId);
    scope.failAudit = true;
    try {
      // La transacción se cae con la auditoría: el handler no devuelve una
      // respuesta a medias, propaga (Next responde 500).
      await expect(bulk({ action: "tax", ids: [mine.id], purchaseTaxIvaPct: 19 })).rejects.toThrow();
    } finally {
      scope.failAudit = false;
    }
    // Ni el dato ni el rastro: o las dos cosas, o ninguna.
    expect(await read(mine.id)).toMatchObject({ purchaseTaxIvaPct: null });
    expect(await db.auditEvent.count({ where: { restaurantId: scope.restaurantId, kind: "ingredient.purchase_tax.update" } })).toBe(0);
  });

  it("la auditoría encadena también en peticiones seguidas", async () => {
    const mine = await makeIngredient(scope.restaurantId);
    await bulk({ action: "tax", ids: [mine.id], purchaseTaxIvaPct: 19 });
    await bulk({ action: "tax", ids: [mine.id], purchaseTaxIvaPct: 5 });
    const audit = await db.auditEvent.findMany({
      where: { restaurantId: scope.restaurantId, kind: "ingredient.purchase_tax.update" },
      orderBy: [{ occurredAt: "asc" }, { id: "asc" }],
    });
    expect(audit).toHaveLength(2);
    const diffs = audit.map((a) => a.diff as { before: { purchaseTaxIvaPct: number | null }; after: { purchaseTaxIvaPct: number | null } });
    expect(diffs[0].before.purchaseTaxIvaPct).toBeNull();
    expect(diffs[0].after.purchaseTaxIvaPct).toBe(19);
    // La segunda parte de 19, no de NULL: el «antes» se lee bajo la misma
    // transacción que escribe.
    expect(diffs[1].before.purchaseTaxIvaPct).toBe(19);
    expect(diffs[1].after.purchaseTaxIvaPct).toBe(5);
  });

  it("sin los módulos del comercio no hace nada", async () => {
    const mine = await makeIngredient(scope.restaurantId, { purchaseTaxIvaPct: 5 });
    scope.denied = true;
    expect((await bulk({ action: "tax", ids: [mine.id], purchaseTaxIvaPct: 19 })).status).toBe(403);
    expect(await read(mine.id)).toMatchObject({ purchaseTaxIvaPct: 5 });
  });
});

describe("acción masiva «archivar / recuperar»", () => {
  it("archiva varios y recupera varios", async () => {
    const a = await makeIngredient(scope.restaurantId);
    const b = await makeIngredient(scope.restaurantId);
    expect(await (await bulk({ action: "active", ids: [a.id, b.id], active: false })).json()).toMatchObject({ updated: 2 });
    expect((await read(a.id)).active).toBe(false);
    expect((await read(b.id)).active).toBe(false);
    expect(await (await bulk({ action: "active", ids: [a.id, b.id], active: true })).json()).toMatchObject({ updated: 2 });
    expect((await read(a.id)).active).toBe(true);
  });

  it("los que ya estaban así no se cuentan como cambiados", async () => {
    const already = await makeIngredient(scope.restaurantId, { active: false });
    const j = await (await bulk({ action: "active", ids: [already.id], active: false })).json();
    expect(j.updated).toBe(0);
    expect(j.changedIds).toEqual([]);
  });

  it("H9: archivar en masa espera el cierre de inventario del comercio", async () => {
    const mine = await makeIngredient(scope.restaurantId);
    // Mientras otra transacción tiene tomado el cierre, el lote no puede
    // colarse: la llamada no debe terminar antes de que aquella suelte.
    let released = false;
    const holder = db.$transaction(async (tx) => {
      await lockStock(tx, scope.restaurantId);
      await new Promise((r) => setTimeout(r, 700));
      released = true;
    }, { timeout: 15_000 });
    await new Promise((r) => setTimeout(r, 120));
    const response = await bulk({ action: "active", ids: [mine.id], active: false });
    expect(response.status).toBe(200);
    expect(released, "el lote se saltó el cierre de inventario").toBe(true);
    await holder;
    expect((await read(mine.id)).active).toBe(false);
  });

  it("H12: archivar también informa solicitados, cambiados y sin cambio", async () => {
    const a = await makeIngredient(scope.restaurantId);
    const yaArchivado = await makeIngredient(scope.restaurantId, { active: false });
    const j = await (await bulk({ action: "active", ids: [a.id, yaArchivado.id, "no-existe"], active: false })).json();
    expect(j).toMatchObject({ requested: 3, updated: 1, unchanged: 1, skipped: 1 });
  });

  it("no archiva insumos de otro comercio", async () => {
    const otherTenant = await makeTenant();
    const foreign = await makeIngredient(otherTenant);
    const mine = await makeIngredient(scope.restaurantId);
    await bulk({ action: "active", ids: [mine.id, foreign.id], active: false });
    expect((await read(foreign.id)).active).toBe(true);
    expect((await read(mine.id)).active).toBe(false);
  });
});
