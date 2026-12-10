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
-- si no consigue el candado en 5 s, falla y el despliegue lo reintenta, en
-- vez de encolar al resto del tráfico tras un AccessExclusiveLock.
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

-- Sin candado exclusivo: no bloquea a quien esté leyendo o escribiendo.
ALTER TABLE "Ingredient" VALIDATE CONSTRAINT "Ingredient_purchaseTax_defined_check";
ALTER TABLE "Ingredient" VALIDATE CONSTRAINT "Ingredient_purchaseTaxIvaPct_range_check";
