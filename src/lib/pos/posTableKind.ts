// `TableKind.pos` — ORDEN DE DESPLIEGUE Y ROLLBACK.
//
// La política vive acá y no en el SQL de la migración porque Prisma guarda
// el checksum de cada migración aplicada: editar ese archivo después de
// que salga a producción hace fallar el siguiente `migrate deploy`. Este
// se puede actualizar cuando la realidad cambie.
//
// ── El riesgo ─────────────────────────────────────────────────────────
// `ALTER TYPE "TableKind" ADD VALUE 'pos'` es aditivo e inofensivo. Lo que
// NO es inofensivo es que exista una FILA con ese valor mientras siga
// corriendo el color anterior del blue/green: su cliente de Prisma no
// conoce 'pos' y lanza «Value 'pos' not found in enum 'TableKind'» al
// LEERLA, no sólo al escribirla. Basta con que una consulta la traiga.
//
// ── Las reglas ────────────────────────────────────────────────────────
//
//   1. La migración y el código que sólo LEE filas `pos` salen primero y
//      se dejan estables en los dos colores. La pantalla del POS —lo
//      único que las CREA— sale en una entrega posterior.
//   2. Ninguna fila `pos` puede nacer con `Restaurant.posEnabled` en
//      false. El interruptor es, además del permiso del dueño, el freno
//      que impide que aparezcan filas antes de tiempo.
//   3. Rollback: hay UN SOLO momento sin retorno, y es la primera fila
//      `pos` que se crea.
//
//      · Antes de esa fila, volver a cualquier versión anterior es
//        seguro: el valor del enum existe pero nadie lo usa.
//      · Después, el piso de rollback es una versión cuyo lector
//        entienda `pos` — esta o una posterior. Nunca una anterior.
//
//      No hay salida por «borrar las filas»: `Order.tableId → Table` es
//      ON DELETE RESTRICT (ver el baseline), así que una fila `pos` con
//      órdenes no se puede borrar aunque estén cobradas, y tampoco
//      querríamos: nos llevaríamos el historial de ventas por delante.
//      PostgreSQL tampoco deja quitar un valor de un enum; deshacer el
//      esquema exigiría recrear el tipo y reescribir la columna.
//
//      Dicho de otra forma: esta migración es de ida. Lo que sigue
//      siendo reversible es el INTERRUPTOR (`Restaurant.posEnabled`):
//      apagarlo detiene la creación de filas nuevas al instante, que es
//      la palanca de emergencia real.
//
// ── La mitigación que ya está puesta ──────────────────────────────────
// Las consultas que leen mesas piden en el WHERE los `kind` que necesitan,
// en vez de traerlas todas y filtrar en memoria:
//
//   · `src/app/operator/tables/page.tsx` — standard, pickup y manual.
//   · `src/lib/tables/salonTables.ts`    — el salón, sólo standard; el
//     datáfono, sólo `number >= 0`.
//
// Así una fila `pos` no viaja a pantallas que no la esperan, ni siquiera
// dentro de la misma versión.

/** Los `kind` que dibuja la pantalla de Mesas. Nunca un tiquete de caja. */
export const FLOOR_TABLE_KINDS = ["standard", "pickup", "manual"] as const;
