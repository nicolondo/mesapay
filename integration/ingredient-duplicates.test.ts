// Insumos duplicados por facturas con IA (queja del dueño, 2026-12-16):
// barrera del servidor en los tres caminos que crean insumos, aprendizaje de
// las decisiones y confirmaciones simultáneas. Base local aislada.
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import type { PurchaseInvoiceExtraction } from "../src/lib/anthropic";
import { db } from "../src/lib/db";
import { GET as readInvoice } from "../src/app/api/operator/purchase-invoices/[id]/route";
import { POST as confirmInvoice } from "../src/app/api/operator/purchase-invoices/[id]/confirm/route";
import { POST as createIngredient } from "../src/app/api/operator/ingredients/route";
import { POST as confirmImport } from "../src/app/api/operator/inventory-import/confirm/route";
import { POST as askAi } from "../src/app/api/operator/purchase-invoices/[id]/candidates-ai/route";

const scope = vi.hoisted(() => ({ restaurantId: "", ai: vi.fn() }));
// La IA SIEMPRE simulada: ninguna llamada real a Anthropic.
vi.mock("../src/lib/erp/invoiceCandidateAi", () => ({ decideInvoiceCandidatesWithAi: scope.ai }));
vi.mock("../src/lib/secureApi", () => ({ secureApi: (handler: unknown) => handler }));
vi.mock("../src/auth", () => ({ auth: async () => ({ user: { role: "operator" } }) }));
vi.mock("../src/lib/activeRestaurant", () => ({ getActiveRestaurantId: async () => scope.restaurantId }));

const dbUrl = new URL(process.env.DATABASE_URL ?? "postgresql://localhost/invalid");
if (!["127.0.0.1", "localhost"].includes(dbUrl.hostname) || !/^\/mesapay_.*(?:test|validation)$/.test(dbUrl.pathname)) {
  throw new Error("Isolated local database required");
}

const tenantIds: string[] = [];
let owner: Awaited<ReturnType<typeof tenant>>;
let foreign: Awaited<ReturnType<typeof tenant>>;

async function tenant() {
  const restaurant = await db.restaurant.create({
    data: { name: "Insumos duplicados", slug: `insumos-dup-${randomUUID()}`, enabledModules: ["purchasing", "inventory"] },
  });
  tenantIds.push(restaurant.id);
  const supplier = await db.supplier.create({ data: { restaurantId: restaurant.id, name: "Licores del Valle", taxId: "900555111" } });
  const wine = await db.ingredient.create({ data: { restaurantId: restaurant.id, name: "Vino Angelica Zapata Malbec", measureKind: "count" } });
  const cheese = await db.ingredient.create({ data: { restaurantId: restaurant.id, name: "Queso mozzarella", measureKind: "mass" } });
  const archived = await db.ingredient.create({ data: { restaurantId: restaurant.id, name: "Queso azul", measureKind: "mass", active: false } });
  return { restaurant, supplier, wine, cheese, archived };
}

function extraction(descriptions: string[]): PurchaseInvoiceExtraction {
  return {
    documentType: "factura", supplierName: owner.supplier.name, supplierNit: owner.supplier.taxId,
    supplierInvoiceNumber: null, issueDate: "2026-12-10", currency: "COP",
    lines: descriptions.map((description) => ({
      description, quantity: 6, unit: "und", unitPriceCents: 10000, lineTotalCents: 60000, taxPct: "0", confidence: 0.95,
    })),
    invoiceSubtotalCents: null, invoiceTaxCents: null, invoiceTotalCents: null, invoiceIncCents: null,
    retefuenteCents: null, reteIvaCents: null, reteIcaCents: null, confidence: 0.95,
  };
}

async function pending(descriptions = ["ANGELICA ZAPATA MALBEC 750 ML"], restaurantId = owner.restaurant.id) {
  return db.purchaseInvoiceUpload.create({ data: { restaurantId, fileUrl: "/uploads/dup.pdf", extraction: extraction(descriptions) } });
}

type Line = Record<string, unknown>;
const existing = (ingredientId: string, overrides: Line = {}): Line => ({
  ingredientId, qtyBase: 6, expectedCostCents: 60000, taxPct: 0, sourceLineIndex: 0, ...overrides,
});
// Como la arma la revisión: «nuevo» confirmado por una persona (bloque o «Es
// un insumo nuevo»). Sin `acknowledgedCandidateIds`, no cubre ningún parecido.
const newLine = (name: string, overrides: Line = {}): Line => ({
  ingredientId: null, confirmedNew: true, newIngredientName: name, newIngredientMeasureKind: "count", qtyBase: 6,
  expectedCostCents: 60000, taxPct: 0, sourceLineIndex: 0, ...overrides,
});

function confirm(id: string, lines: Line[]) {
  return confirmInvoice(new Request(`http://localhost/api/operator/purchase-invoices/${id}/confirm`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ supplierId: owner.supplier.id, mode: "draft", lines }),
  }), { params: Promise.resolve({ id }) });
}

async function read(id: string) {
  const response = await readInvoice(new Request(`http://localhost/api/operator/purchase-invoices/${id}`), { params: Promise.resolve({ id }) });
  return (await response.json()) as { match: { lines: Array<Record<string, unknown> & { candidates: { id: string; active: boolean }[] }> } };
}

function post(body: unknown) {
  return createIngredient(new Request("http://localhost/api/operator/ingredients", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  }));
}

function importRows(rows: Line[]) {
  return confirmImport(new Request("http://localhost/api/operator/inventory-import/confirm", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ rows }),
  }));
}

const names = async () => (await db.ingredient.findMany({ where: { restaurantId: owner.restaurant.id }, orderBy: { name: "asc" } })).map((i) => i.name);

function ai(id: string, body: Record<string, unknown> = {}) {
  return askAi(new Request(`http://localhost/api/operator/purchase-invoices/${id}/candidates-ai`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  }), { params: Promise.resolve({ id }) });
}

beforeEach(async () => {
  scope.ai.mockReset();
  owner = await tenant();
  foreign = await tenant();
  scope.restaurantId = owner.restaurant.id;
});
afterAll(async () => {
  await db.stockMovement.deleteMany({ where: { restaurantId: { in: tenantIds } } });
  await db.purchaseOrder.deleteMany({ where: { restaurantId: { in: tenantIds } } });
  await db.restaurant.deleteMany({ where: { id: { in: tenantIds } } });
  await db.$disconnect();
});

describe("factura: la línea por decidir", () => {
  it("lee la factura guardada con candidatos (también archivados) y solo de este comercio", async () => {
    const upload = await pending(["ANGELICA ZAPATA MALBEC 750 ML", "QUESO AZUL X KG", "QSO MOZZ X 2.5KG"]);
    const { match } = await read(upload.id);
    expect(match.lines.map((line) => line.decision)).toEqual(["decide", "decide", "decide"]);
    expect(match.lines[0].candidates[0].id).toBe(owner.wine.id);
    expect(match.lines[1].candidates[0]).toMatchObject({ id: owner.archived.id, active: false });
    expect(match.lines[2].candidates[0].id).toBe(owner.cheese.id);
    const foreignIds = [foreign.wine.id, foreign.cheese.id, foreign.archived.id];
    expect(match.lines.flatMap((line) => line.candidates.map((c) => c.id)).some((id) => foreignIds.includes(id))).toBe(false);
  });

  it("nada se crea en silencio: una línea nueva sin la confirmación explícita se rechaza, haya o no parecidos", async () => {
    const upload = await pending(["BOLSA BASURA NEGRA 90X110"]);
    const before = await names();
    const response = await confirm(upload.id, [newLine("Bolsa basura negra 90x110", { confirmedNew: undefined })]);
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "new_ingredient_unconfirmed", lines: [{ index: 0, sourceLineIndex: 0 }] });
    expect(await names()).toEqual(before);
    expect((await db.purchaseInvoiceUpload.findUniqueOrThrow({ where: { id: upload.id } })).status).toBe("pending");
    // Confirmada, se crea y se recuerda para el proveedor.
    expect((await confirm(upload.id, [newLine("Bolsa basura negra 90x110")])).status).toBe(201);
    expect(await db.supplierInvoiceAlias.count({ where: { supplierId: owner.supplier.id } })).toBe(1);
  });

  it("sin decidir (crear sin ver los parecidos) se rechaza con los candidatos y no crea nada", async () => {
    const upload = await pending();
    const before = await names();
    const response = await confirm(upload.id, [newLine("Angelica zapata malbec 750 ml")]);
    expect(response.status).toBe(409);
    const body = await response.json();
    expect(body).toMatchObject({ error: "similar_ingredient", lines: [{ index: 0, sourceLineIndex: 0 }] });
    expect(body.lines[0].candidates[0]).toMatchObject({ id: owner.wine.id, name: owner.wine.name });
    expect(await names()).toEqual(before);
    expect((await db.purchaseInvoiceUpload.findUniqueOrThrow({ where: { id: upload.id } })).status).toBe("pending");
  });

  it("«es este» usa el existente y recuerda el texto del proveedor; la siguiente factura empareja sola", async () => {
    const upload = await pending();
    const response = await confirm(upload.id, [existing(owner.wine.id, { rememberMatch: true })]);
    expect(response.status).toBe(201);
    const items = await db.purchaseOrderItem.findMany({ where: { purchaseOrder: { restaurantId: owner.restaurant.id } } });
    expect(items.map((i) => i.ingredientId)).toEqual([owner.wine.id]);
    expect(await db.supplierInvoiceAlias.findMany({ where: { supplierId: owner.supplier.id } })).toEqual([
      expect.objectContaining({ ingredientId: owner.wine.id, sourceDescription: "ANGELICA ZAPATA MALBEC 750 ML" }),
    ]);
    const next = await read((await pending()).id);
    expect(next.match.lines[0]).toMatchObject({ decision: "auto", matchSource: "alias", ingredient: { kind: "matched", ingredient: { id: owner.wine.id } } });
  });

  it("«es nuevo» confirmado crea el insumo y recuerda la decisión: la siguiente factura no vuelve a dudar", async () => {
    const upload = await pending(["ANGELICA ZAPATA MALBEC RESERVA 750 ML"]);
    const response = await confirm(upload.id, [newLine("Angelica zapata malbec reserva 750 ml", {
      confirmedNew: true, acknowledgedCandidateIds: [owner.wine.id],
    })]);
    expect(response.status).toBe(201);
    const created = await db.ingredient.findFirstOrThrow({ where: { restaurantId: owner.restaurant.id, name: "Angelica zapata malbec reserva 750 ml" } });
    const aliases = await db.supplierInvoiceAlias.findMany({ where: { supplierId: owner.supplier.id } });
    expect(aliases).toEqual([expect.objectContaining({ ingredientId: created.id, sourceDescription: "ANGELICA ZAPATA MALBEC RESERVA 750 ML" })]);
    const next = await read((await pending(["ANGELICA ZAPATA MALBEC RESERVA 750 ML"])).id);
    expect(next.match.lines[0]).toMatchObject({ decision: "auto", matchSource: "alias", ingredient: { ingredient: { id: created.id } } });
  });

  it("confirmar como distinto un candidato NO cubre otro que no se vio", async () => {
    await db.ingredient.create({ data: { restaurantId: owner.restaurant.id, name: "Angelica Zapata Malbec", measureKind: "count" } });
    const upload = await pending();
    const response = await confirm(upload.id, [newLine("Angelica zapata malbec 750 ml", {
      confirmedNew: true, acknowledgedCandidateIds: [owner.wine.id, foreign.wine.id],
    })]);
    expect(response.status).toBe(409);
    const body = await response.json();
    expect(body.lines[0].candidates.map((c: { name: string }) => c.name)).toEqual(["Angelica Zapata Malbec"]);
  });

  it("una línea nueva con «recordar» pero sin la decisión explícita sigue siendo inválida (400)", async () => {
    const upload = await pending();
    const response = await confirm(upload.id, [newLine("Angelica zapata malbec 750 ml", { rememberMatch: true, confirmedNew: undefined })]);
    expect(response.status).toBe(400);
    expect((await response.json()).error).toBe("alias_invalid");
  });

  it("un insumo de otro comercio sigue siendo 400 aunque otra línea tenga parecidos", async () => {
    const upload = await pending(["ANGELICA ZAPATA MALBEC 750 ML", "QSO MOZZ"]);
    const response = await confirm(upload.id, [newLine("Angelica zapata malbec 750 ml"), existing(foreign.cheese.id, { sourceLineIndex: 1 })]);
    expect(response.status).toBe(400);
    expect((await response.json()).error).toBe("ingredient_not_found");
  });

  it("dos líneas de la misma factura con el mismo producto nuevo crean UN insumo", async () => {
    const upload = await pending(["TOALLA DE COCINA X 6", "Toalla de cocina"]);
    const response = await confirm(upload.id, [
      newLine("Toalla de cocina"), newLine("TOALLA DE COCINA", { sourceLineIndex: 1 }),
    ]);
    expect(response.status).toBe(201);
    expect((await names()).filter((n) => /toalla/i.test(n))).toEqual(["Toalla de cocina"]);
  });

  it("dos líneas NUEVAS parecidas entre sí (o el mismo nombre con otra medida) piden decidir: uno o dos", async () => {
    const upload = await pending(["LIMON TAHITI", "LIMON TAITI", "LIMON TAHITI UND"]);
    const similar = await confirm(upload.id, [
      newLine("Limon tahiti", { newIngredientMeasureKind: "mass" }),
      newLine("Limon taiti", { newIngredientMeasureKind: "mass", sourceLineIndex: 1 }),
    ]);
    expect(similar.status).toBe(409);
    expect(await similar.json()).toMatchObject({
      error: "similar_new_lines", lines: [{ index: 1, otherIndex: 0, sourceLineIndex: 1, otherSourceLineIndex: 0, sameName: false }],
    });
    const otherMeasure = await confirm(upload.id, [
      newLine("Limon tahiti", { newIngredientMeasureKind: "mass" }),
      newLine("LIMON TAHITI", { newIngredientMeasureKind: "count", sourceLineIndex: 2 }),
    ]);
    expect(otherMeasure.status).toBe(409);
    expect(await otherMeasure.json()).toMatchObject({ error: "similar_new_lines", lines: [{ index: 1, sameName: true }] });
    // Mismo nombre exacto con otra unidad: «son dos» no vale (el nombre es único) → 409, nunca 400.
    const exact = await confirm(upload.id, [
      newLine("Limon tahiti", { newIngredientMeasureKind: "mass" }),
      newLine("Limon tahiti", { newIngredientMeasureKind: "count", sourceLineIndex: 2, distinctFromLines: [0] }),
    ]);
    expect(exact.status).toBe(409);
    expect(await exact.json()).toMatchObject({ error: "similar_new_lines", lines: [{ index: 1, otherIndex: 0, exactName: true }] });
    expect((await names()).filter((n) => /lim[oó]n/i.test(n))).toEqual([]);
    // «Son dos distintos», confirmado por una persona: se crean los dos.
    const ok = await confirm(upload.id, [
      newLine("Limon tahiti", { newIngredientMeasureKind: "mass" }),
      newLine("Limon taiti", { newIngredientMeasureKind: "mass", sourceLineIndex: 1, distinctFromLines: [0] }),
    ]);
    expect(ok.status).toBe(201);
    expect((await names()).filter((n) => /lim[oó]n/i.test(n))).toEqual(["Limon tahiti", "Limon taiti"]);
  });

  it("tres líneas nuevas: la que el aviso da por fusionada reutiliza el insumo ya creado (dos, no tres)", async () => {
    const upload = await pending(["GUAYABA KG", "GUAYABA UND", "guayaba kg"]);
    const response = await confirm(upload.id, [
      newLine("Guayaba", { newIngredientMeasureKind: "mass" }),
      newLine("GUAYABA", { newIngredientMeasureKind: "count", sourceLineIndex: 1, distinctFromLines: [0] }),
      newLine("Guayabá", { newIngredientMeasureKind: "mass", sourceLineIndex: 2 }),
    ]);
    expect(response.status).toBe(201);
    expect((await names()).filter((n) => /guayab/i.test(n)).sort()).toEqual(["GUAYABA", "Guayaba"]);
  });
});

describe("confirmaciones simultáneas", () => {
  it("dos facturas con el mismo producto nuevo a la vez → un solo insumo", async () => {
    const [a, b] = [await pending(["SERVILLETA COCTEL X 100"]), await pending(["SERVILLETA COCTEL X 100"])];
    const responses = await Promise.all([confirm(a.id, [newLine("Servilleta coctel")]), confirm(b.id, [newLine("Servilleta coctel")])]);
    expect(responses.map((r) => r.status).sort()).toEqual([201, 201]);
    expect((await names()).filter((n) => /servilleta/i.test(n))).toEqual(["Servilleta coctel"]);
    const items = await db.purchaseOrderItem.findMany({ where: { purchaseOrder: { restaurantId: owner.restaurant.id } } });
    expect(new Set(items.map((i) => i.ingredientId)).size).toBe(1);
  });

  it("dos facturas con nombres parecidos a la vez → la segunda debe decidir", async () => {
    const [a, b] = [await pending(["PALILLO PINCHO BAMBU"]), await pending(["PALILLOS PINCHO BAMBU X 100"])];
    const responses = await Promise.all([
      confirm(a.id, [newLine("Palillo pincho bambu")]),
      confirm(b.id, [newLine("Palillos pincho bambu")]),
    ]);
    expect(responses.map((r) => r.status).sort()).toEqual([201, 409]);
    expect((await names()).filter((n) => /palillo/i.test(n))).toHaveLength(1);
  });

  it("dos altas manuales parecidas a la vez → una sola", async () => {
    const responses = await Promise.all([
      post({ name: "Harina de maiz precocida", measureKind: "mass" }),
      post({ name: "Harina de maíz precocida", measureKind: "mass" }),
    ]);
    expect(responses.map((r) => r.status).sort()).toEqual([201, 409]);
    expect((await names()).filter((n) => /harina/i.test(n))).toHaveLength(1);
  });
});

describe("alta manual e importación de inventario", () => {
  it("el alta manual avisa «ya existe uno parecido» y crea solo si se confirma", async () => {
    const response = await post({ name: "Queso mozarela", measureKind: "mass" });
    expect(response.status).toBe(409);
    const body = await response.json();
    expect(body).toMatchObject({ error: "similar_exists", candidates: [{ id: owner.cheese.id, name: "Queso mozzarella", strong: true }] });
    expect(body.candidates[0]).toHaveProperty("looksSame");
    expect((await post({ name: "Queso mozarela", measureKind: "mass", similarConfirmed: [foreign.cheese.id] })).status).toBe(409);
    expect((await post({ name: "Queso mozarela", measureKind: "mass", similarConfirmed: [owner.cheese.id] })).status).toBe(201);
    // El nombre exacto sigue siendo name_taken, con el existente.
    const taken = await post({ name: "Queso mozzarella", measureKind: "mass" });
    expect(taken.status).toBe(409);
    expect((await taken.json()).error).toBe("name_taken");
    // Lo que no se parece se crea sin preguntar.
    expect((await post({ name: "Bolsa de basura", measureKind: "count" })).status).toBe(201);
  });

  it("la importación rechaza las filas parecidas, crea con confirmación y no duplica dentro del archivo", async () => {
    const row = (name: string, overrides: Line = {}): Line => ({
      matchedIngredientId: null, name, measureKind: "mass", qtyBase: 0, totalCostCents: 0, ...overrides,
    });
    const blocked = await importRows([row("Azúcar morena"), row("Queso mozarela"), row("QUESO MOZARELLA")]);
    expect(blocked.status).toBe(409);
    const body = await blocked.json();
    expect(body.error).toBe("similar_exists");
    expect(body.rows.map((r: { index: number }) => r.index)).toEqual([1, 2]);
    expect((await names()).includes("Azúcar morena")).toBe(false);
    const ok = await importRows([
      row("Azúcar morena"), row("AZUCAR MORENA"),
      row("Queso mozarela", { similarConfirmed: [owner.cheese.id] }),
    ]);
    expect(ok.status).toBe(201);
    expect(await ok.json()).toMatchObject({ created: 2 });
    expect((await names()).filter((n) => /az[uú]car/i.test(n))).toEqual(["Azúcar morena"]);
  });

  it("la importación compara también las filas nuevas entre sí", async () => {
    const row = (name: string, overrides: Line = {}): Line => ({
      matchedIngredientId: null, name, measureKind: "mass", qtyBase: 0, totalCostCents: 0, ...overrides,
    });
    const blocked = await importRows([row("Pimienta guayabita"), row("Pimienta guayavita"), row("Pimienta guayabita", { measureKind: "count" })]);
    expect(blocked.status).toBe(409);
    expect(await blocked.json()).toEqual({
      error: "similar_rows", rows: [
        { index: 1, otherIndex: 0, sameName: false, exactName: false }, { index: 2, otherIndex: 0, sameName: true, exactName: true },
      ],
    });
    expect((await names()).filter((n) => /pimienta/i.test(n))).toEqual([]);
    const ok = await importRows([row("Pimienta guayabita"), row("Pimienta guayavita", { distinctFromRows: [0] })]);
    expect(ok.status).toBe(201);
    expect((await names()).filter((n) => /pimienta/i.test(n))).toEqual(["Pimienta guayabita", "Pimienta guayavita"]);
  });
});

describe("recomendación con IA de una factura ya leída", () => {
  it("envía solo las líneas por decidir, con candidatos del propio catálogo y sus presentaciones", async () => {
    await db.supplierIngredient.create({ data: {
      supplierId: owner.supplier.id, ingredientId: owner.wine.id, presentationLabel: "Caja × 6", contentQty: 6,
    } });
    scope.ai.mockResolvedValue({ ok: true, decisions: [
      { sourceLineIndex: 0, verdict: "same", ingredientId: owner.wine.id, confidence: "high", reason: "Mismo vino." },
    ] });
    const upload = await pending(["ANGELICA ZAPATA MALBEC 750 ML", "BOLSA DE BASURA", "QSO MOZZ X 2.5KG"]);
    const response = await ai(upload.id, { supplierId: owner.supplier.id, sourceLineIndexes: [0, 1], locale: "en" });
    expect(response.status).toBe(200);
    expect((await response.json()).decisions).toEqual([expect.objectContaining({ ingredientId: owner.wine.id })]);
    expect(scope.ai).toHaveBeenCalledTimes(1);
    const { lines, locale } = scope.ai.mock.calls[0][0];
    expect(locale).toBe("en");
    // Línea 1 (sin parecidos) y línea 2 (no pedida) no viajan.
    expect(lines.map((l: { sourceLineIndex: number }) => l.sourceLineIndex)).toEqual([0]);
    expect(lines[0].candidates[0]).toMatchObject({ id: owner.wine.id, presentations: ["Caja × 6"] });
    const foreignIds = new Set([foreign.wine.id, foreign.cheese.id, foreign.archived.id]);
    expect(lines.flatMap((l: { candidates: { id: string }[] }) => l.candidates).some((c: { id: string }) => foreignIds.has(c.id))).toBe(false);
    // Nada se guarda.
    expect(await db.supplierInvoiceAlias.count({ where: { supplierId: owner.supplier.id } })).toBe(0);
  });

  it("sin dudas no llama a la IA; la IA caída no rompe nada; otro comercio no puede pedirla", async () => {
    const clean = await pending(["BOLSA DE BASURA"]);
    expect(await (await ai(clean.id)).json()).toEqual({ decisions: [] });
    expect(scope.ai).not.toHaveBeenCalled();
    scope.ai.mockResolvedValue({ ok: false, error: "ai_unavailable" });
    const doubtful = await pending();
    expect((await ai(doubtful.id)).status).toBe(502);
    expect((await db.purchaseInvoiceUpload.findUniqueOrThrow({ where: { id: doubtful.id } })).status).toBe("pending");
    const theirs = await pending(["ANGELICA ZAPATA MALBEC 750 ML"], foreign.restaurant.id);
    expect((await ai(theirs.id)).status).toBe(404);
    expect((await ai(doubtful.id, { supplierId: foreign.supplier.id })).status).toBe(404);
  });
});
