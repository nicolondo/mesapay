-- POS de mostrador: interruptores por comercio y nombre del cliente.
--
--   Restaurant.posEnabled      → el dueño enciende el POS desde
--                                /operator/settings/caja. Apagado por
--                                defecto: ningún comercio de hoy cambia.
--   Restaurant.posTipSuggested → ¿se sugiere propina al cobrar en caja?
--                                En mostrador no hay servicio en mesa, así
--                                que el default es NO.
--   Restaurant.posPrintTicket  → ¿tiquete impreso en cada cobro del POS?
--                                NULL = el default del modo de servicio
--                                (mostrador sí, mesas no), resuelto en
--                                src/lib/pos/posSettings.ts.
--   Order.customerName         → el nombre con el que se llama al cliente
--                                ("Laura"). NULL = el cajero no lo escribió;
--                                las pantallas caen al código corto.
--
-- Todo aditivo y anulable o con default: la versión anterior del blue/green
-- ignora las cuatro columnas y sigue sirviendo sin cambios.

-- AlterTable
ALTER TABLE "Restaurant" ADD COLUMN     "posEnabled" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "posPrintTicket" BOOLEAN,
ADD COLUMN     "posTipSuggested" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "Order" ADD COLUMN     "customerName" TEXT;
