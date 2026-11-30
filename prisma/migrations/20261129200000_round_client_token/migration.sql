-- IDEMPOTENCIA DE UNA RONDA.
--
-- `POST /api/tenant/[slug]/orders` no tenía forma de distinguir «el mismo
-- envío otra vez» de «otra ronda igual». Si la respuesta se perdía (red
-- del datáfono, pestaña recargada, doble toque), reintentar duplicaba los
-- platos y el cobro salía por el doble.
--
-- El cajero manda ahora un token por INTENTO de envío; el servidor, si ya
-- tiene una ronda con ese token en esa cuenta, la devuelve en vez de crear
-- otra. Sólo se lee y se escribe en los TIQUETES DE CAJA (`kind = pos`):
-- en cualquier otra mesa el token se ignora y la ronda sigue naciendo con
-- la columna en null, igual que antes.
--
-- Aditiva y compatible con blue/green: columna nullable y un índice único
-- que en PostgreSQL admite tantos NULL como haga falta, así que el color
-- viejo —que nunca la escribe— sigue insertando rondas sin tocarla.
-- Rollback: basta con dejar de mandar el token; la columna puede quedarse.
--
-- EL FRENO DE ESPERA. Las dos sentencias toman AccessExclusiveLock sobre
-- `Round`. En producción la tabla es pequeña (7.490 filas, 2,6 MB: el
-- índice se construye en milisegundos), así que no hace falta partirlo en
-- CONCURRENTLY; lo que no queremos es que, si justo hay una transacción
-- larga encima, el despliegue encole las escrituras de rondas detrás del
-- lock. Con `lock_timeout` la migración falla rápido, `migrate deploy`
-- aborta y el color viejo se queda sirviendo.
--
-- Medido con Prisma 6.19.3 (ver integration/round-client-token-migration.test.ts):
-- ejecuta el archivo dentro de una transacción implícita, así que el
-- `SET LOCAL` alcanza a las dos sentencias siguientes. Con otra sesión
-- sosteniendo ACCESS EXCLUSIVE sobre `Round`, `migrate deploy` abortó a
-- los 2 s con el código 55P03 en vez de esperar los 25 s del lock.
SET LOCAL lock_timeout = '5s';

ALTER TABLE "Round" ADD COLUMN "clientToken" TEXT;

-- La IDENTIDAD del intento, guardada y no reconstruida: SHA-256 del
-- cuerpo canónico de las líneas que se confirmaron. Compararlo contra
-- los `OrderItem` fallaba en los dos sentidos —dos opciones «A» y «B»
-- daban la misma firma que una llamada «A|B», y borrar un plato dejaba
-- `menuItemId` en null y rompía un reintento legítimo—. Ver
-- src/lib/pos/posRoundToken.ts.
ALTER TABLE "Round" ADD COLUMN "clientBodyHash" TEXT;

CREATE UNIQUE INDEX "Round_orderId_clientToken_key" ON "Round"("orderId", "clientToken");
