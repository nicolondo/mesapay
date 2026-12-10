-- Impuesto de COMPRA por defecto del insumo.
--
-- ADITIVA y segura con blue/green: dos columnas nuevas anulables (o con
-- default), sin backfill, sin tocar ninguna fila existente y sin recalcular
-- nada. El color viejo no las nombra, así que sigue leyendo y escribiendo
-- insumos igual; revertir el despliegue las deja sin uso, no rompe nada.
--
-- `purchaseTaxIvaPct` NULL = «sin definir»: la línea de compra sigue tomando
-- el impuesto del historial de la última compra, como hasta hoy. 0 = «sin
-- impuesto» elegido a propósito, que SÍ manda sobre el historial.
ALTER TABLE "Ingredient" ADD COLUMN "purchaseTaxIvaPct" INTEGER;
ALTER TABLE "Ingredient" ADD COLUMN "purchaseTaxInc" BOOLEAN NOT NULL DEFAULT false;

-- «Sin definir» es UN estado, no dos columnas que puedan contradecirse: el
-- impuesto al consumo solo es significativo con la tarifa definida.
ALTER TABLE "Ingredient" ADD CONSTRAINT "Ingredient_purchaseTax_defined_check"
  CHECK ("purchaseTaxIvaPct" IS NOT NULL OR "purchaseTaxInc" = false);

-- Misma validación que el API (tarifa de IVA en 0..100).
ALTER TABLE "Ingredient" ADD CONSTRAINT "Ingredient_purchaseTaxIvaPct_range_check"
  CHECK ("purchaseTaxIvaPct" IS NULL OR ("purchaseTaxIvaPct" >= 0 AND "purchaseTaxIvaPct" <= 100));
