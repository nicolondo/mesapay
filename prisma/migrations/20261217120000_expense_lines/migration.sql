-- Gastos con VARIOS ÍTEMS (Contabilidad → Gastos), como las líneas de una
-- orden de compra. ADITIVA y compatible con el despliegue blue/green:
--
--  · No se borra ni se renombra nada de "Expense": la cabecera sigue
--    guardando los TOTALES del documento (costo, base, IVA, INC,
--    retenciones, total a pagar) y la versión anterior del código sigue
--    leyendo y creando gastos como siempre.
--  · Un gasto que cree la versión anterior durante el cambio de color nace
--    sin líneas: la versión nueva lo lee como UNA línea implícita con los
--    datos de su cabecera (`effectiveExpenseLines`), así que no se pierde.
--  · Los gastos existentes pasan a tener UNA línea equivalente (relleno de
--    abajo), sin cambiar ninguno de sus totales, impuestos, retenciones,
--    saldos, pagos ni asientos.
--
-- Revertir: la versión anterior ignora la tabla y las dos columnas nuevas.
-- Para quitarlas del todo: DROP TABLE "ExpenseLine"; DROP INDEX
-- "Expense_id_restaurantId_key"; ALTER TABLE "Expense" DROP COLUMN
-- "footerDiscountPct", DROP COLUMN "footerDiscountCents"; y borrar la fila
-- de esta migración en "_prisma_migrations". Los totales de la cabecera
-- nunca dejaron de estar al día, así que no se pierde ningún importe.
BEGIN;
SET LOCAL lock_timeout='5s';

-- AlterTable: descuento de PIE tal como se digitó (el TOTAL sigue en "discountCents").
ALTER TABLE "Expense" ADD COLUMN     "footerDiscountCents" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "footerDiscountPct" INTEGER;

-- CreateTable
CREATE TABLE "ExpenseLine" (
    "id" TEXT NOT NULL,
    "expenseId" TEXT NOT NULL,
    "restaurantId" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "description" TEXT,
    "accountCode" TEXT,
    "costCenterId" TEXT,
    "subtotalCents" INTEGER NOT NULL,
    "discountPct" INTEGER,
    "discountCents" INTEGER NOT NULL DEFAULT 0,
    "orderDiscountCents" INTEGER NOT NULL DEFAULT 0,
    "baseCents" INTEGER NOT NULL,
    "ivaPct" INTEGER NOT NULL DEFAULT 0,
    "ivaCents" INTEGER NOT NULL DEFAULT 0,
    "incCents" INTEGER NOT NULL DEFAULT 0,
    "costCents" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ExpenseLine_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ExpenseLine_restaurantId_accountCode_idx" ON "ExpenseLine"("restaurantId", "accountCode");

-- CreateIndex
CREATE INDEX "ExpenseLine_costCenterId_idx" ON "ExpenseLine"("costCenterId");

-- CreateIndex
CREATE UNIQUE INDEX "ExpenseLine_expenseId_position_key" ON "ExpenseLine"("expenseId", "position");

-- CreateIndex: destino de la llave compuesta (pocas decenas de gastos: sin CONCURRENTLY).
CREATE UNIQUE INDEX "Expense_id_restaurantId_key" ON "Expense"("id", "restaurantId");

-- AddForeignKey: la línea cuelga de un gasto de SU MISMO comercio.
ALTER TABLE "ExpenseLine" ADD CONSTRAINT "ExpenseLine_expenseId_restaurantId_fkey" FOREIGN KEY ("expenseId", "restaurantId") REFERENCES "Expense"("id", "restaurantId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ExpenseLine" ADD CONSTRAINT "ExpenseLine_restaurantId_fkey" FOREIGN KEY ("restaurantId") REFERENCES "Restaurant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ExpenseLine" ADD CONSTRAINT "ExpenseLine_costCenterId_fkey" FOREIGN KEY ("costCenterId") REFERENCES "CostCenter"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- precheck:start
-- Ningún gasto puede quedar con un valor de lista (base + descuento) que no
-- quepa en INTEGER: si lo hubiera, la migración se detiene con un mensaje
-- claro (y se deshace entera) en vez de truncar o fallar a medias. La API
-- siempre los limitó a 2.000.000.000 centavos; en producción el mayor es
-- 1.651.500.000.
DO $$
DECLARE
  bad INTEGER;
BEGIN
  SELECT count(*) INTO bad FROM "Expense" e
  WHERE (CASE WHEN e."baseCents" > 0 THEN e."baseCents" ELSE e."amountCents" END)::bigint + e."discountCents" > 2147483647
     OR e."amountCents" < 0 OR e."baseCents" < 0 OR e."discountCents" < 0 OR e."ivaCents" < 0 OR e."incCents" < 0;
  IF bad > 0 THEN
    RAISE EXCEPTION 'expense_lines: % gastos con importes fuera de rango (negativos o base + descuento > 2147483647)', bad;
  END IF;
END $$;
-- precheck:end

-- backfill:start
-- Una línea equivalente por gasto (y plantilla) que todavía no tenga.
-- Idempotente (NOT EXISTS). La base de un gasto anterior a los impuestos
-- es su valor ("baseCents" = 0 → "amountCents", como `expenseBaseCents`); el
-- costo de la línea es SIEMPRE el de la cabecera, que es lo que ya va al
-- PYG y al asiento. El ALTER TABLE de arriba tiene "Expense" bloqueada
-- hasta el COMMIT: ningún gasto entra mientras tanto.
INSERT INTO "ExpenseLine" (
  "id", "expenseId", "restaurantId", "position", "description", "accountCode", "costCenterId",
  "subtotalCents", "discountPct", "discountCents", "orderDiscountCents", "baseCents",
  "ivaPct", "ivaCents", "incCents", "costCents", "createdAt"
)
SELECT
  'el_' || md5(e."id"), e."id", e."restaurantId", 0, NULL, e."accountCode", e."costCenterId",
  ((CASE WHEN e."baseCents" > 0 THEN e."baseCents" ELSE e."amountCents" END)::bigint + e."discountCents")::integer,
  NULL, e."discountCents", 0,
  CASE WHEN e."baseCents" > 0 THEN e."baseCents" ELSE e."amountCents" END,
  e."ivaPct", e."ivaCents", e."incCents", e."amountCents", e."createdAt"
FROM "Expense" e
WHERE NOT EXISTS (SELECT 1 FROM "ExpenseLine" l WHERE l."expenseId" = e."id");
-- backfill:end

-- Invariantes de cada línea (las mismas reglas del API). Se crean NOT VALID
-- y DESPUÉS del relleno: las líneas nuevas se validan siempre; las copiadas
-- de la cabecera se validan acá abajo y, si algún gasto viejo trajera un
-- dato raro, se avisa (NOTICE) en vez de tumbar el despliegue: su línea es
-- una copia exacta de la cabecera, que es lo que ya está en los libros.
-- OJO: NOT VALID sólo exime a las filas que YA existían al crear la regla;
-- PostgreSQL la exige en todo INSERT y en todo UPDATE posterior, también de
-- esas filas viejas. Una línea copiada que la incumpliera no se podría
-- actualizar (p. ej. al trasladar su cuenta a una auxiliar, chart.ts): el
-- UPDATE fallaría con check_violation. Por eso, si alguna queda NOT VALID,
-- hay que corregir ese gasto (editarlo lo reescribe con líneas nuevas que
-- cumplen la regla). Verificado en producción (2026-12-16): 0 de 53 gastos
-- la incumplen y ninguno tiene importes nulos, así que las tres quedan
-- validadas. Las sumas van en BIGINT para que validar nunca desborde.
ALTER TABLE "ExpenseLine" ADD CONSTRAINT "ExpenseLine_amounts_check" CHECK (
  "position" >= 0
  AND "subtotalCents" >= 0 AND "discountCents" >= 0 AND "orderDiscountCents" >= 0
  AND "baseCents" >= 0 AND "ivaCents" >= 0 AND "incCents" >= 0 AND "costCents" >= 0
  AND "ivaPct" >= 0 AND "ivaPct" <= 100
  AND ("discountPct" IS NULL OR ("discountPct" >= 0 AND "discountPct" <= 100))
) NOT VALID;
ALTER TABLE "ExpenseLine" ADD CONSTRAINT "ExpenseLine_base_check"
  CHECK ("baseCents"::bigint = "subtotalCents"::bigint - "discountCents" - "orderDiscountCents") NOT VALID;
ALTER TABLE "ExpenseLine" ADD CONSTRAINT "ExpenseLine_cost_check"
  CHECK (
    "costCents"::bigint >= "baseCents"::bigint + "incCents"
    AND "costCents"::bigint <= "baseCents"::bigint + "incCents" + "ivaCents"
  ) NOT VALID;

DO $$
DECLARE
  c TEXT;
BEGIN
  FOREACH c IN ARRAY ARRAY['ExpenseLine_amounts_check', 'ExpenseLine_base_check', 'ExpenseLine_cost_check'] LOOP
    BEGIN
      EXECUTE format('ALTER TABLE "ExpenseLine" VALIDATE CONSTRAINT %I', c);
    EXCEPTION WHEN check_violation THEN
      RAISE NOTICE 'expense_lines: % queda NOT VALID (hay líneas copiadas de gastos viejos que no la cumplen)', c;
    END;
  END LOOP;
END $$;

-- verify:start
-- Verificación: TODOS los gastos tienen líneas y la suma de sus líneas es
-- su cabecera al centavo (costo, base, IVA, INC y descuento). Si algo no
-- cuadra, la migración entera se deshace y el despliegue no sigue.
DO $$
DECLARE
  bad INTEGER;
BEGIN
  SELECT count(*) INTO bad
  FROM "Expense" e
  LEFT JOIN (
    SELECT "expenseId",
           count(*) AS n,
           sum("costCents") AS cost,
           sum("baseCents") AS base,
           sum("ivaCents") AS iva,
           sum("incCents") AS inc,
           sum("discountCents"::bigint + "orderDiscountCents") AS discount
    FROM "ExpenseLine" GROUP BY "expenseId"
  ) l ON l."expenseId" = e."id"
  WHERE l.n IS NULL
     OR l.cost <> e."amountCents"
     OR l.base <> (CASE WHEN e."baseCents" > 0 THEN e."baseCents" ELSE e."amountCents" END)
     OR l.iva <> e."ivaCents"
     OR l.inc <> e."incCents"
     OR l.discount <> e."discountCents";
  IF bad > 0 THEN
    RAISE EXCEPTION 'expense_lines: % gastos cuya suma de líneas no es su cabecera', bad;
  END IF;
END $$;
-- verify:end

COMMIT;
