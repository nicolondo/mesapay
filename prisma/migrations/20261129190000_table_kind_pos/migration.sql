-- POS de mostrador: un TIQUETE DE CAJA es una fila `Table` oculta.
--
--   TableKind.pos → mesa oculta reutilizable del punto de venta, una por
--                   tiquete abierto (numerada desde -1000 hacia abajo).
--                   Mismo mecanismo que `manual` (src/lib/manualInvoice.ts),
--                   pero sus platos SÍ van a cocina y la ronda es prepago.
--
-- Va SOLA en su migración, igual que `cash` (20260918170000) y `kushki_bre_b`
-- (20261113150000): PostgreSQL no deja USAR un valor de enum en la misma
-- transacción que lo agrega. Las columnas que la acompañan están en la
-- migración siguiente, y ninguna referencia a 'pos' vive acá.
--
-- Aditiva y compatible con blue/green: la versión anterior nunca ve una fila
-- `pos` porque todas las consultas del salón filtran por `kind = 'standard'`
-- (src/lib/tables/salonTables.ts) o por `number >= 0`.

-- ORDEN DE DESPLIEGUE Y ROLLBACK: agregar el valor es seguro, pero CREAR
-- filas con él no lo es hasta que esta versión esté activa en los dos
-- colores — el Prisma anterior revienta al LEER una fila `pos`, no sólo al
-- escribirla. La política completa, con la mitigación ya aplicada y qué
-- hacer para volver atrás, vive en `src/lib/pos/posTableKind.ts`: ese
-- archivo se puede actualizar, este no (Prisma guarda su checksum y un
-- `migrate deploy` falla si cambia después de aplicada).

-- AlterEnum
ALTER TYPE "TableKind" ADD VALUE 'pos';
