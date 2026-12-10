import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { afterAll, expect, it } from "vitest";
import { db } from "../src/lib/db";
import { loadRetentionConceptsFull } from "../src/lib/erp/reports/taxesDrillQueries";
import { pickPurchaseRetefuenteConcept } from "../src/lib/erp/purchaseRetentions";
import { loadRetentionConcepts } from "../src/lib/erp/retenciones";

const url = new URL(process.env.DATABASE_URL ?? "postgresql://localhost/invalid");
if (!["127.0.0.1", "localhost"].includes(url.hostname) || !/^\/mesapay_.*(?:test|validation)$/.test(url.pathname)) {
  throw new Error("Isolated local database required");
}
const migration = "prisma/migrations/20261210120000_retention_one_percent/migration.sql";
const name = "Retención en la fuente (1%)";
const standard = { kind: "retefuente", accountCode: "236505", base: "subtotal", thresholdUvt: 0 };
const tenants: string[] = [];
async function tenant(seeded: boolean) {
  const { id } = await db.restaurant.create({ data: { name: "Demo retención", slug: randomUUID() } });
  tenants.push(id);
  if (seeded) await db.accountingConfig.create({ data: { restaurantId: id, retentionConceptsSeededAt: new Date() } });
  return id;
}

afterAll(async () => {
  await db.auditEvent.deleteMany({ where: { restaurantId: { in: tenants } } });
  await db.restaurant.deleteMany({ where: { id: { in: tenants } } });
  await db.$disconnect();
});

it("reconoce la siembra del color anterior y conserva la identidad de un concepto con nombre de compras", async () => {
  const restaurantId = await tenant(true);
  const c = await db.retentionConcept.create({ data: { ...standard, restaurantId, name: "Compras especiales",
    ratePpm: null, rateBps: 100, accountCode: "236525", thresholdUvt: 2 } });
  const active = (await loadRetentionConcepts(restaurantId)).filter(row => row.active);
  expect(active).toHaveLength(1);
  expect(active[0]).toMatchObject({ id: c.id, name: c.name, accountCode: "236525", thresholdUvt: 2, manualOnly: true });
  expect(pickPurchaseRetefuenteConcept(active)).toBeNull();
  const review = await loadRetentionConceptsFull(restaurantId);
  expect(review).toEqual([expect.objectContaining({ name: c.name, manualOnly: true })]);
  await db.retentionConcept.update({ where: { id: c.id }, data: { active: false } });
  expect((await loadRetentionConcepts(restaurantId)).filter(row => row.active)).toEqual([]);
});

it("migra una sola vez, respeta nombres y tarifas exactas, y deja la siembra pendiente al comercio nuevo", async () => {
  const [empty, legacy, precise, collision, fresh] = await Promise.all([true, true, true, true, false].map(tenant));
  const data = (restaurantId: string, label: string, ratePpm: number | null, rateBps: number) =>
    ({ ...standard, restaurantId, name: label, ratePpm, rateBps });
  const legacyRow = await db.retentionConcept.create({ data: data(legacy!, "Fletes", null, 100) });
  const preciseRow = await db.retentionConcept.create({ data: { ...data(precise!, "Otra", 10000, 250), active: true } });
  await db.retentionConcept.createMany({ data: [
    data(collision!, "  RETENCION   EN LA FUENTE (1%) ", 10001, 100),
    data(collision!, name + " (2)", 25000, 250),
  ] });
  await db.ledgerAccount.create({ data: {
    restaurantId: collision!, code: "236505", name: "Retención en la fuente", type: "pasivo",
    nature: "credito", level: 4, postable: true, active: false,
  } });
  const sql = readFileSync(migration, "utf8");
  // El SQL real recorre todos los comercios sembrados. Revierte también cualquier
  // cambio ajeno al fixture antes de devolver la base a las demás integraciones.
  const rollback = new Error("fixture verificado");
  await expect(db.$transaction(async tx => {
    await tx.$executeRawUnsafe(sql);
    await tx.$executeRawUnsafe(sql);
    const ids = [empty!, legacy!, precise!, collision!];
    const rows = await tx.retentionConcept.findMany({ where: { restaurantId: { in: ids }, active: true } });
    expect(rows).toHaveLength(4);
    expect(rows.find(c => c.restaurantId === empty)).toMatchObject({ ...standard, name, ratePpm: 10000, rateBps: 100, catalogKey: null });
    expect(rows.find(c => c.restaurantId === legacy)).toMatchObject({ id: legacyRow.id, name: "Fletes", ratePpm: null });
    expect(rows.find(c => c.restaurantId === precise)).toMatchObject({ id: preciseRow.id, ratePpm: 10000, rateBps: 100 });
    expect(rows.find(c => c.restaurantId === collision)).toMatchObject({ name: name + " (3)", accountCode: "236505" });
    expect(await tx.ledgerAccount.count({ where: { restaurantId: collision, active: true } })).toBe(0);
    expect(await tx.retentionConcept.count({ where: { restaurantId: { in: ids } } })).toBe(6);
    expect(await tx.retentionConcept.count({ where: { restaurantId: fresh } })).toBe(0);
    const events = await tx.auditEvent.findMany({ where: { restaurantId: { in: ids } } });
    expect(events).toHaveLength(4);
    expect(events.find(e => e.restaurantId === empty)).toMatchObject({
      kind: "retention_concept.create", actorEmail: "system", actorRole: "system", actorUserId: null,
      targetType: "retention_concept", targetId: rows.find(c => c.restaurantId === empty)!.id,
      diff: { after: { ...standard, name, active: true, ratePpm: 10000, catalogKey: null } },
    });
    expect(events.find(e => e.restaurantId === legacy)).toMatchObject({ kind: "retention_concept.update",
      diff: { before: { active: false, ratePpm: 10000 }, after: { active: true, ratePpm: 10000 } } });
    expect(events.find(e => e.restaurantId === precise)).toMatchObject({ kind: "retention_concept.update",
      diff: { before: { active: true, ratePpm: 25000 }, after: { active: true, ratePpm: 10000 } } });
    // Una repetición tras una edición humana tampoco la deshace.
    await tx.retentionConcept.update({ where: { id: legacyRow.id }, data: { active: false } });
    await tx.retentionConcept.delete({ where: { id: rows.find(c => c.restaurantId === empty)!.id } });
    await tx.$executeRawUnsafe(sql);
    expect(await tx.retentionConcept.count({ where: { restaurantId: empty } })).toBe(0);
    expect(await tx.retentionConcept.findUniqueOrThrow({ where: { id: legacyRow.id } })).toMatchObject({ active: false });
    throw rollback;
  })).rejects.toBe(rollback);
  const [first, second] = await Promise.all([loadRetentionConcepts(fresh!), loadRetentionConcepts(fresh!)]);
  expect(first).toEqual(second);
  expect(first).toHaveLength(6);
  expect(first.filter(c => c.active)).toEqual([expect.objectContaining({ name, ratePpm: 10000, rateBps: 100 })]);
});
