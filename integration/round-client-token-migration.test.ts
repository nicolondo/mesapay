// EL FRENO DE ESPERA DE LA MIGRACIÓN `20261129200000_round_client_token`.
//
// Las dos sentencias toman AccessExclusiveLock sobre `Round`. La tabla es
// pequeña en producción (7.490 filas, 2,6 MB: el índice se construye en
// milisegundos), así que no se parte en CONCURRENTLY; lo que no queremos
// es que, si justo hay una transacción larga encima, el despliegue encole
// las escrituras de rondas detrás del lock. Con `lock_timeout` la
// migración falla rápido, `migrate deploy` aborta y el color viejo sigue
// sirviendo.
//
// MEDIDO A MANO con Prisma 6.19.3, con otra sesión sosteniendo ACCESS
// EXCLUSIVE sobre `Round`: `migrate deploy` abortó a los 2 s con el
// código 55P03 («lock_not_available») en vez de esperar los 25 s del
// lock, y dejó la migración marcada como fallida. Es decir: Prisma
// ejecuta el archivo dentro de una transacción implícita y el `SET LOCAL`
// alcanza a las dos sentencias siguientes.
//
// Acá se fijan las dos mitades de esa medición que SÍ se pueden repetir
// en cada corrida: la forma del archivo y que PostgreSQL honre el
// `SET LOCAL` de una transacción sobre un DDL bloqueado.
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { db } from "../src/lib/db";

const url = new URL(process.env.DATABASE_URL ?? "postgresql://localhost/invalid");
if (!["127.0.0.1", "localhost"].includes(url.hostname) || !/^\/mesapay_.*(?:test|validation)$/.test(url.pathname)) {
  throw new Error("Isolated local database required");
}

const FILE = "prisma/migrations/20261129200000_round_client_token/migration.sql";

afterAll(() => db.$disconnect());

describe("la forma del archivo", () => {
  const sql = readFileSync(FILE, "utf8");
  const statements = sql
    .split("\n")
    .filter((l) => l.trim() && !l.trim().startsWith("--"))
    .join(" ");

  it("pone el freno ANTES de cualquier DDL", () => {
    const freno = statements.indexOf("SET LOCAL lock_timeout");
    const alter = statements.indexOf("ALTER TABLE");
    const index = statements.indexOf("CREATE UNIQUE INDEX");
    expect(freno).toBeGreaterThanOrEqual(0);
    expect(freno).toBeLessThan(alter);
    expect(freno).toBeLessThan(index);
  });

  it("el freno es de 5 s: un despliegue no espera más que eso", () => {
    expect(statements).toContain("SET LOCAL lock_timeout = '5s'");
  });

  it("no usa CONCURRENTLY, que no cabe en una transacción de migración", () => {
    expect(statements).not.toContain("CONCURRENTLY");
  });
});

describe("PostgreSQL honra el freno sobre un DDL bloqueado", () => {
  it("con la tabla tomada por otra sesión, el DDL falla en vez de esperar", async () => {
    const tabla = `lock_probe_${randomUUID().replace(/-/g, "")}`;
    await db.$executeRawUnsafe(`CREATE TABLE "${tabla}" (id int)`);
    try {
      // Sesión A: toma ACCESS EXCLUSIVE y se queda un rato.
      const bloqueo = db.$transaction(
        async (tx) => {
          await tx.$executeRawUnsafe(`LOCK TABLE "${tabla}" IN ACCESS EXCLUSIVE MODE`);
          await tx.$executeRawUnsafe(`SELECT pg_sleep(3)`);
        },
        { timeout: 20_000 },
      );
      await new Promise((r) => setTimeout(r, 300));

      // Sesión B: lo mismo que hace la migración — el freno primero.
      const empezó = Date.now();
      const intento = db.$transaction(
        async (tx) => {
          await tx.$executeRawUnsafe(`SET LOCAL lock_timeout = '500ms'`);
          await tx.$executeRawUnsafe(`ALTER TABLE "${tabla}" ADD COLUMN "clientToken" TEXT`);
        },
        { timeout: 20_000 },
      );
      await expect(intento).rejects.toThrow();
      // Falló por el freno, no por haber esperado a que A soltara.
      expect(Date.now() - empezó).toBeLessThan(2_000);
      await bloqueo;
    } finally {
      await db.$executeRawUnsafe(`DROP TABLE IF EXISTS "${tabla}"`);
    }
  }, 30_000);
});
