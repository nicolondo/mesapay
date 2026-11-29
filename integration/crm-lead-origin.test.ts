import { readFileSync } from "node:fs";
import { afterAll, expect, it } from "vitest";
import { db } from "../src/lib/db";

const database = new URL(process.env.DATABASE_URL ?? "postgres://localhost/invalid");
if (!["localhost", "127.0.0.1"].includes(database.hostname) || !/^\/mesapay_.*(?:test|validation)$/.test(database.pathname))
  throw new Error("Isolated local test database required");
afterAll(() => db.$disconnect());

it("backfills legacy sources once using the creation event, including targetId as fallback", async () => {
  const sql = readFileSync(new URL("../prisma/migrations/20261129180000_crm_lead_origin/migration.sql", import.meta.url), "utf8");
  const update = sql.match(/UPDATE "CrmLead" AS l[\s\S]*?;/)![0];
  await db.$transaction(async tx => {
    await tx.$executeRaw`CREATE TEMP TABLE "CrmLead" (id text, source text, "createdVia" "CrmLeadChannel", "dataSource" "CrmLeadDataSource") ON COMMIT DROP`;
    await tx.$executeRaw`CREATE TEMP TABLE "AuditEvent" (kind text, diff jsonb, "targetId" text) ON COMMIT DROP`;
    const fixtures = [
      ["Investigación pública · correo300", "mcp", "web_research"],
      ["MESAPAY Sales · Guía institucional ProBarranquilla, julio 2025", "mcp", "directory"],
      ["MESAPAY Sales · Directorio público ACODRES Tolima", "mcp", "directory"],
      ["MESAPAY Sales · Perfil empresarial administrado por el negocio", "mcp", "web_research"],
      ["MESAPAY Sales · Apollo + sitio oficial", "mcp", "apollo"],
      ["MESAPAY Sales · Sitio oficial", "mcp", "web_research"],
      ["MESAPAY Sales · Directorio público local", "mcp", "directory"],
      ["MESAPAY Sales · Contacto ya guardado en APOLLO + verificación pública", "mcp", "apollo"],
      ["INVESTIGACION PUBLICA", "mcp", "web_research"],
      ["GUI\u0301A INSTITUCIONAL + sitio oficial", "manual", "directory"],
      ["DIRECTORIO + APÓLLO + investigación", "manual", "apollo"],
      ["prospeccion-medellin-jun2026", "manual", "other"], [null, "manual", "other"],
      ["csv", "import", "other"], ["Apollo", "manual", "apollo"], ["csv", "mcp", "other"],
    ] as const;
    for (const [index, [source, via]] of fixtures.entries()) {
      const id = String(index);
      await tx.$executeRaw`INSERT INTO "CrmLead" (id,source) VALUES (${id},${source})`;
      const diff = { tool: via === "mcp" ? "crear_prospecto" : "editar_prospecto", resourceId: index === 0 ? undefined : id };
      await tx.$executeRaw`INSERT INTO "AuditEvent" VALUES ('crm.mcp.write',${JSON.stringify(diff)}::jsonb,${id})`;
    }
    expect(await tx.$executeRawUnsafe(update)).toBe(fixtures.length);
    expect(await tx.$executeRawUnsafe(update)).toBe(0);
    expect(await tx.$queryRaw`SELECT source,"createdVia","dataSource" FROM "CrmLead" ORDER BY id::int`)
      .toEqual(fixtures.map(([source, createdVia, dataSource]) => ({ source, createdVia, dataSource })));
  });
});

it("classifies old writers during blue/green and honors the new writer's explicit channel and source", async () => {
  const rollback = new Error("rollback fixtures");
  await expect(db.$transaction(async tx => {
    const user = await tx.user.create({ data: { email: "origin-" + crypto.randomUUID() + "@example.invalid", role: "comercial", passwordHash: "unused" } });
    const createOld = async (source: string) => {
      const id = crypto.randomUUID();
      await tx.$executeRaw`INSERT INTO "CrmLead"
        (id, name, "countryCode", source, "createdByUserId", "assignedToUserId", "updatedAt")
        VALUES (${id}, 'Fixture', 'CO', ${source}, ${user.id}, ${user.id}, CURRENT_TIMESTAMP)`;
      return id;
    };
    const csv = await createOld("csv");
    expect(await tx.crmLead.findUniqueOrThrow({ where: { id: csv } })).toMatchObject({ createdVia: "import", dataSource: "other" });
    const directory = await createOld("GUIA INSTITUCIONAL");
    expect(await tx.crmLead.findUniqueOrThrow({ where: { id: directory } })).toMatchObject({ createdVia: "manual", dataSource: "directory" });
    const oldMcp = await createOld("Apollo + sitio oficial");
    await tx.auditEvent.create({ data: {
      kind: "crm.mcp.write", summary: "crear_prospecto", actorEmail: user.email, actorRole: user.role, actorUserId: user.id,
      targetId: oldMcp, diff: { tool: "crear_prospecto", resourceId: oldMcp, fields: ["name", "source"] },
    } });
    expect(await tx.crmLead.findUniqueOrThrow({ where: { id: oldMcp } })).toMatchObject({ createdVia: "mcp", dataSource: "apollo" });
    const manual = await tx.crmLead.create({ data: {
      name: "Fixture", countryCode: "CO", source: "csv", dataSource: "referral", createdVia: "manual",
      createdByUserId: user.id, assignedToUserId: user.id,
    } });
    expect(manual).toMatchObject({ createdVia: "manual", dataSource: "referral" });
    throw rollback;
  })).rejects.toBe(rollback);
});
