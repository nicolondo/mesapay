-- Validación de las dos restricciones del impuesto de compra.
--
-- Va en su PROPIA migración —y por tanto en su propia transacción— a
-- propósito: en la anterior, el `ALTER TABLE ... ADD COLUMN` deja un
-- AccessExclusiveLock vigente hasta el commit, así que validar allí mismo lo
-- mantenía tomado todo ese rato. Acá el VALIDATE solo necesita un
-- ShareUpdateExclusiveLock, que convive con lecturas y escrituras.
--
-- Si un intento se cancela por `lock_timeout`, Prisma registra la migración
-- como fallida y el siguiente despliegue devuelve P3009. Para recuperarlo:
--   npx prisma migrate resolve --rolled-back 20261210180100_ingredient_purchase_tax_validate
-- y volver a desplegar. Comprobar antes que no quedó a medias con:
--   SELECT conname, convalidated FROM pg_constraint
--    WHERE conname LIKE 'Ingredient_purchaseTax%';
SET LOCAL lock_timeout = '5s';

ALTER TABLE "Ingredient" VALIDATE CONSTRAINT "Ingredient_purchaseTax_defined_check";
ALTER TABLE "Ingredient" VALIDATE CONSTRAINT "Ingredient_purchaseTaxIvaPct_range_check";
