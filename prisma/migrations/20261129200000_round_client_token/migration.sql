-- IDEMPOTENCIA DE UNA RONDA.
--
-- `POST /api/tenant/[slug]/orders` no tenía forma de distinguir «el mismo
-- envío otra vez» de «otra ronda igual». Si la respuesta se perdía (red
-- del datáfono, pestaña recargada, doble toque), reintentar duplicaba los
-- platos y el cobro salía por el doble.
--
-- El cliente manda ahora un token por INTENTO de envío; el servidor, si ya
-- tiene una ronda con ese token en esa cuenta, la devuelve en vez de crear
-- otra. Es OPCIONAL: sin token, el comportamiento es el de siempre.
--
-- Aditiva y compatible con blue/green: columna nullable y un índice único
-- que en PostgreSQL admite tantos NULL como haga falta, así que el color
-- viejo —que nunca la escribe— sigue insertando rondas sin tocarla.
-- Rollback: basta con dejar de mandar el token; la columna puede quedarse.
ALTER TABLE "Round" ADD COLUMN "clientToken" TEXT;

CREATE UNIQUE INDEX "Round_orderId_clientToken_key" ON "Round"("orderId", "clientToken");
