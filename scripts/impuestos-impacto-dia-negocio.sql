-- IMPACTO de alinear «Impuestos del período» con el día de negocio (Bogotá +
-- hora de corte del comercio), como el motor contable. SOLO LECTURA: corre
-- dentro de una transacción READ ONLY que termina en ROLLBACK.
--
-- Regla VIEJA: el mes del documento era su mes UTC (el mes cortaba a las
-- 19:00 de Bogotá del último día).
-- Regla NUEVA: el mes es el del DÍA DE NEGOCIO: instante − 5 h (Bogotá)
-- − hora de corte (acotada a 0..23; cualquier otro valor = 0, como la app).
-- Con corte 5, del 1.º a las 05:00 al 1.º siguiente a las 05:00.
--
-- Cambian de período sólo los documentos que se cortan por un INSTANTE:
--   venta      factura de una cuenta cobrada, por `Order.paidAt`
--   compra     compra recibida, por `PurchaseOrder.receivedAt`
--   reembolso  reembolso de la pasarela SIN nota crédito (la parte ligada a
--              una nota aceptada la resta la nota, como `loadUnlinkedRefundsCents`),
--              por `KushkiTransaction.createdAt`
--   anulacion_nc_proveedor  anulación de nota crédito de proveedor con IVA/INC, por `voidedAt`
--   nc_venta_pendiente_dian nota crédito de venta aún NO aceptada (revisión
--              informativa), por `createdAt`; ésta pasa a día civil de Bogotá
--              (sin hora de corte), como la fecha fiscal de las aceptadas.
-- No cambian: gastos y notas crédito de proveedor (por su FECHA), notas
-- crédito de venta aceptadas (por su fecha fiscal) y el libro (asientos).
--
-- Columnas: comercio, tipo, franja, mes_antes → mes_ahora, documentos y el
-- impuesto que se mueve (centavos y pesos). Sin datos de clientes ni proveedores.
-- franja:
--   zona_horaria  de 19:00 a 23:59 de Bogotá del último día: su fecha civil
--                 (la de la factura electrónica) y su día de negocio coinciden;
--                 sólo lo movía el corte UTC.
--   hora_corte    de 00:00 a la hora de corte del día 1: su fecha civil es la
--                 del mes nuevo, pero el día de negocio (y el libro) es el
--                 último del mes anterior.
--   civil         notas pendientes (día civil de Bogotá, sin hora de corte).
-- «impuesto» = INC/IVA de la factura (embebido + líneas libres del
-- snapshot), IVA de las líneas recibidas de la compra, IVA+INC de la nota de
-- proveedor; en reembolsos es el MONTO sin nota (el impuesto estimado sale de
-- ahí con la tarifa del mes), en notas pendientes el impuesto de la nota.
--
-- Reembolsos ligados a notas: por pedido, la capacidad de sus notas aceptadas
-- (total − lo que canceló cartera + propina devuelta fuera de cartera,
-- `noteAvailableCents`) cubre sus reembolsos en orden cronológico — es lo que
-- da el cruce del motor (`matchOrderNotesAndRefunds`): nunca quedan a la vez
-- un pasivo de nota abierto y un reembolso sin cubrir. Aproximación: una nota
-- aceptada que la app aún no fijó (`accountingStampedAt` nulo) cuenta con
-- cartera 0, y no se valida aquí que sus líneas cuadren al centavo.
--
-- Uso (lectura): psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f scripts/impuestos-impacto-dia-negocio.sql

BEGIN TRANSACTION READ ONLY;

WITH tenant AS (
  SELECT r."id", r."name",
         CASE WHEN r."businessDayCutoffHour" BETWEEN 0 AND 23 THEN r."businessDayCutoffHour" ELSE 0 END AS cutoff
  FROM "Restaurant" r
),
note_capacity AS (
  -- Lo que las notas ACEPTADAS de cada pedido le reconocen al cliente fuera de cartera.
  SELECT s."orderId",
         SUM(GREATEST(0, c."totalCents"::numeric - COALESCE(c."receivableCents", 0))
             + CASE WHEN c."tipReceivableCents" IS NULL THEN 0
                    ELSE GREATEST(0, COALESCE(c."tipRefundCents", 0)::numeric - GREATEST(0, c."tipReceivableCents")) END) AS capacity
  FROM "CreditNote" c
  JOIN "DianDocument" d ON d."creditNoteId" = c."id" AND d."state"::text = 'accepted'
  JOIN "SimpleInvoice" s ON s."id" = c."originalInvoiceId"
  JOIN "Order" o ON o."id" = s."orderId" AND o."paidAt" IS NOT NULL AND o."compedAt" IS NULL
  WHERE c."abandonedAt" IS NULL
  GROUP BY s."orderId"
),
refunds AS (
  -- Cada reembolso con la parte que NO cubren las notas de su pedido.
  SELECT k."restaurantId", k."createdAt",
         k."amountCents"::numeric - LEAST(
           GREATEST(k."amountCents", 0)::numeric,
           GREATEST(0, COALESCE(nc.capacity, 0) - COALESCE(SUM(GREATEST(k."amountCents", 0)::numeric) OVER (
             PARTITION BY p."orderId" ORDER BY k."createdAt", k."id"
             ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), 0))
         ) AS unlinked
  FROM "KushkiTransaction" k
  LEFT JOIN "Payment" p ON p."id" = k."paymentId"
  LEFT JOIN note_capacity nc ON nc."orderId" = p."orderId"
  WHERE k."kind" = 'refund'
),
docs AS (
  -- Ventas facturadas (cobro).
  SELECT s."restaurantId" AS rid, 'venta'::text AS tipo, o."paidAt" AS at, 'negocio'::text AS regla,
         CASE WHEN COALESCE(s."snapshot" ->> 'salesTaxKind', '') = 'none' THEN 0
              ELSE COALESCE((s."snapshot" ->> 'embeddedTaxCents')::numeric, 0) END
         + COALESCE((s."snapshot" ->> 'taxCents')::numeric, 0) AS impuesto
  FROM "SimpleInvoice" s
  JOIN "Order" o ON o."id" = s."orderId"
  WHERE o."paidAt" IS NOT NULL

  UNION ALL
  -- Compras recibidas: IVA de lo recibido (misma fórmula que `purchaseLineAmounts`).
  SELECT p."restaurantId", 'compra', p."receivedAt", 'negocio',
         COALESCE((
           SELECT SUM(CASE
                        WHEN i."expectedTaxCents" IS NULL THEN ROUND(i."receivedCostCents"::numeric * GREATEST(i."taxPct", 0) / 100)
                        WHEN i."expectedCostCents" = 0 THEN 0
                        ELSE ROUND(i."expectedTaxCents"::numeric * i."receivedCostCents" / i."expectedCostCents")
                      END)
           FROM "PurchaseOrderItem" i WHERE i."purchaseOrderId" = p."id"
         ), 0)
  FROM "PurchaseOrder" p
  WHERE p."receivedAt" IS NOT NULL

  UNION ALL
  -- Reembolsos de la pasarela, sólo la parte sin nota crédito.
  SELECT r."restaurantId", 'reembolso', r."createdAt", 'negocio', r.unlinked
  FROM refunds r
  WHERE r.unlinked > 0

  UNION ALL
  -- Anulaciones de notas crédito de proveedores que discriminan IVA o INC.
  SELECT n."restaurantId", 'anulacion_nc_proveedor', n."voidedAt", 'negocio', (n."ivaCents"::numeric + n."incCents")
  FROM "SupplierCreditNote" n
  WHERE n."status" = 'voided' AND n."voidedAt" IS NOT NULL AND (n."ivaCents" > 0 OR n."incCents" > 0)

  UNION ALL
  -- Notas crédito de venta aún sin aceptar por la DIAN (revisión informativa).
  SELECT c."restaurantId", 'nc_venta_pendiente_dian', c."createdAt", 'civil', c."taxCents"::numeric
  FROM "CreditNote" c
  LEFT JOIN "DianDocument" d ON d."creditNoteId" = c."id"
  WHERE c."abandonedAt" IS NULL AND (d."id" IS NULL OR d."state"::text <> 'accepted')
),
moved AS (
  SELECT t."id" AS rid, t."name" AS comercio, t.cutoff, d.tipo,
         to_char(d.at - interval '5 hours', 'YYYY-MM') AS mes_civil,
         to_char(d.at, 'YYYY-MM') AS mes_antes,
         to_char(d.at - interval '5 hours'
                      - make_interval(hours => CASE WHEN d.regla = 'negocio' THEN t.cutoff ELSE 0 END),
                 'YYYY-MM') AS mes_ahora,
         d.impuesto
  FROM docs d
  JOIN tenant t ON t."id" = d.rid
)
SELECT rid AS comercio_id, comercio, cutoff AS hora_corte, tipo,
       CASE WHEN tipo = 'nc_venta_pendiente_dian' THEN 'civil'
            WHEN mes_civil = mes_ahora THEN 'zona_horaria'
            ELSE 'hora_corte' END AS franja,
       mes_antes, mes_ahora,
       COUNT(*) AS documentos,
       SUM(impuesto)::bigint AS impuesto_centavos,
       ROUND(SUM(impuesto) / 100.0, 2) AS impuesto_pesos
FROM moved
WHERE mes_antes <> mes_ahora
GROUP BY 1, 2, 3, 4, 5, 6, 7
ORDER BY comercio, mes_ahora, tipo, franja, mes_antes;

-- Resumen por comercio y MES: cuántos documentos y cuánto impuesto ENTRAN al
-- mes con la regla nueva y cuántos SALEN (neto = entran − salen).
WITH tenant AS (
  SELECT r."id", r."name",
         CASE WHEN r."businessDayCutoffHour" BETWEEN 0 AND 23 THEN r."businessDayCutoffHour" ELSE 0 END AS cutoff
  FROM "Restaurant" r
),
note_capacity AS (
  -- Lo que las notas ACEPTADAS de cada pedido le reconocen al cliente fuera de cartera.
  SELECT s."orderId",
         SUM(GREATEST(0, c."totalCents"::numeric - COALESCE(c."receivableCents", 0))
             + CASE WHEN c."tipReceivableCents" IS NULL THEN 0
                    ELSE GREATEST(0, COALESCE(c."tipRefundCents", 0)::numeric - GREATEST(0, c."tipReceivableCents")) END) AS capacity
  FROM "CreditNote" c
  JOIN "DianDocument" d ON d."creditNoteId" = c."id" AND d."state"::text = 'accepted'
  JOIN "SimpleInvoice" s ON s."id" = c."originalInvoiceId"
  JOIN "Order" o ON o."id" = s."orderId" AND o."paidAt" IS NOT NULL AND o."compedAt" IS NULL
  WHERE c."abandonedAt" IS NULL
  GROUP BY s."orderId"
),
refunds AS (
  -- Cada reembolso con la parte que NO cubren las notas de su pedido.
  SELECT k."restaurantId", k."createdAt",
         k."amountCents"::numeric - LEAST(
           GREATEST(k."amountCents", 0)::numeric,
           GREATEST(0, COALESCE(nc.capacity, 0) - COALESCE(SUM(GREATEST(k."amountCents", 0)::numeric) OVER (
             PARTITION BY p."orderId" ORDER BY k."createdAt", k."id"
             ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), 0))
         ) AS unlinked
  FROM "KushkiTransaction" k
  LEFT JOIN "Payment" p ON p."id" = k."paymentId"
  LEFT JOIN note_capacity nc ON nc."orderId" = p."orderId"
  WHERE k."kind" = 'refund'
),
docs AS (
  SELECT s."restaurantId" AS rid, 'venta'::text AS tipo, o."paidAt" AS at, 'negocio'::text AS regla,
         CASE WHEN COALESCE(s."snapshot" ->> 'salesTaxKind', '') = 'none' THEN 0
              ELSE COALESCE((s."snapshot" ->> 'embeddedTaxCents')::numeric, 0) END
         + COALESCE((s."snapshot" ->> 'taxCents')::numeric, 0) AS impuesto
  FROM "SimpleInvoice" s JOIN "Order" o ON o."id" = s."orderId" WHERE o."paidAt" IS NOT NULL
  UNION ALL
  SELECT p."restaurantId", 'compra', p."receivedAt", 'negocio',
         COALESCE((SELECT SUM(CASE
                                WHEN i."expectedTaxCents" IS NULL THEN ROUND(i."receivedCostCents"::numeric * GREATEST(i."taxPct", 0) / 100)
                                WHEN i."expectedCostCents" = 0 THEN 0
                                ELSE ROUND(i."expectedTaxCents"::numeric * i."receivedCostCents" / i."expectedCostCents")
                              END)
                   FROM "PurchaseOrderItem" i WHERE i."purchaseOrderId" = p."id"), 0)
  FROM "PurchaseOrder" p WHERE p."receivedAt" IS NOT NULL
  UNION ALL
  SELECT r."restaurantId", 'reembolso', r."createdAt", 'negocio', r.unlinked
  FROM refunds r WHERE r.unlinked > 0
  UNION ALL
  SELECT n."restaurantId", 'anulacion_nc_proveedor', n."voidedAt", 'negocio', (n."ivaCents"::numeric + n."incCents")
  FROM "SupplierCreditNote" n
  WHERE n."status" = 'voided' AND n."voidedAt" IS NOT NULL AND (n."ivaCents" > 0 OR n."incCents" > 0)
),
moved AS (
  SELECT t."id" AS rid, t."name" AS comercio, d.tipo,
         to_char(d.at, 'YYYY-MM') AS mes_antes,
         to_char(d.at - interval '5 hours' - make_interval(hours => t.cutoff), 'YYYY-MM') AS mes_ahora,
         d.impuesto
  FROM docs d JOIN tenant t ON t."id" = d.rid
),
flows AS (
  SELECT rid, comercio, tipo, mes_ahora AS mes, 1 AS entra, 0 AS sale, impuesto AS imp_entra, 0::numeric AS imp_sale
  FROM moved WHERE mes_antes <> mes_ahora
  UNION ALL
  SELECT rid, comercio, tipo, mes_antes, 0, 1, 0, impuesto
  FROM moved WHERE mes_antes <> mes_ahora
)
SELECT rid AS comercio_id, comercio, mes, tipo,
       SUM(entra) AS documentos_entran, SUM(sale) AS documentos_salen,
       (SUM(imp_entra) - SUM(imp_sale))::bigint AS impuesto_neto_centavos,
       ROUND((SUM(imp_entra) - SUM(imp_sale)) / 100.0, 2) AS impuesto_neto_pesos
FROM flows
GROUP BY rid, comercio, mes, tipo
ORDER BY comercio, mes, tipo;

ROLLBACK;
