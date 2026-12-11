-- Impuesto de COMPRA por defecto del insumo.
--
-- ADITIVA y segura con blue/green: dos columnas nuevas (anulable + default),
-- sin backfill, sin tocar ninguna fila existente y sin recalcular nada. El
-- color viejo no las nombra, así que sigue leyendo y escribiendo insumos
-- igual; revertir el despliegue las deja sin uso, no rompe nada.
--
-- `purchaseTaxIvaPct` NULL = «sin definir»: la línea de compra resuelve su
-- impuesto con el historial, como hasta hoy. 0 = «sin impuesto» elegido a
-- propósito, que SÍ manda sobre el historial.

-- Ninguna de estas sentencias puede quedarse esperando detrás de un lector:
-- si no consigue el candado en 5 s, FALLA, en vez de encolar al resto del
-- tráfico tras un AccessExclusiveLock.
--
-- Ojo: repetir el despliegue sin más NO basta. Prisma deja registrado el
-- intento fallido y devuelve P3009. Para recuperarlo:
--   1. comprobar en qué quedó la base:
--        SELECT conname, convalidated FROM pg_constraint
--         WHERE conname LIKE 'Ingredient_purchaseTax%';
--        SELECT column_name FROM information_schema.columns
--         WHERE table_name = 'Ingredient' AND column_name LIKE 'purchaseTax%';
--   2. marcar revertido el intento de ESTA carpeta (la que falló):
--        npx prisma migrate resolve --rolled-back 20261210180000_ingredient_purchase_tax
--   3. volver a desplegar cuando no haya un lector con la transacción abierta.
-- La validación vive en 20261210180100_ingredient_purchase_tax_validate y se
-- recupera igual, con SU propio nombre.
SET LOCAL lock_timeout = '5s';

-- El DEFAULT es constante: PostgreSQL 11+ lo resuelve en el catálogo, sin
-- reescribir el heap.
ALTER TABLE "Ingredient" ADD COLUMN "purchaseTaxIvaPct" INTEGER;
ALTER TABLE "Ingredient" ADD COLUMN "purchaseTaxInc" BOOLEAN NOT NULL DEFAULT false;

-- Las dos comprobaciones se AÑADEN sin validar: el alta es instantánea y ya
-- obliga a toda fila nueva o modificada. La validación de las filas que ya
-- estaban se hace después, y esa sí NO necesita el candado exclusivo
-- (ShareUpdateExclusiveLock: convive con lecturas y escrituras).

-- «Sin definir» es UN estado, no dos columnas que puedan contradecirse: el
-- impuesto al consumo solo es significativo con la tarifa definida.
ALTER TABLE "Ingredient" ADD CONSTRAINT "Ingredient_purchaseTax_defined_check"
  CHECK ("purchaseTaxIvaPct" IS NOT NULL OR "purchaseTaxInc" = false) NOT VALID;

-- Misma validación que el API (tarifa de IVA en 0..100).
ALTER TABLE "Ingredient" ADD CONSTRAINT "Ingredient_purchaseTaxIvaPct_range_check"
  CHECK ("purchaseTaxIvaPct" IS NULL OR ("purchaseTaxIvaPct" >= 0 AND "purchaseTaxIvaPct" <= 100)) NOT VALID;
