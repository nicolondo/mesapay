# Recepción de pedidos Rappi · etapa 1

Contrato para la interfaz y pruebas locales. Ninguna tienda queda vinculada por la migración. Antes de habilitar en un despliegue hay que retirar la versión antigua, tener credenciales y confirmar el contrato con Rappi en DEV, incluida la homologación. Un proceso antiguo no conoce el método de pago ni las exclusiones fiscales.

## Configuración y permisos

- En Admin → Módulos, `rappi` se activa por comercio. Sin módulo o sin una tienda activa las rutas de operador responden 404. Las tiendas suspendidas se tratan como inactivas.
- En el servidor, `MESAPAY_SECRET_KEY` cifra el secreto y los originales recibidos. `RAPPI_MODE=off` por defecto impide la salida HTTP. Para simular acciones locales se exige `RAPPI_MODE=mock` y NODE_ENV distinto de production. Fuera de production no se admite cliente real. En un futuro despliegue con NODE_ENV=production, el modo dev o production requiere `RAPPI_CLIENT_ID`, `RAPPI_CLIENT_SECRET` de plataforma y país del comercio. El modo es único para el proceso. No mezclar bases DEV y producción ni reutilizar identificadores de tiendas. Faltando configuración se obtiene `rappi_not_configured` antes de conectar. Un modo de salida apagado no bloquea por sí solo la recepción firmada de una tienda activa.
- Todas las rutas usan secureApi. Errores internos de aplicación con `{error: código}` que debe traducir la interfaz, sin renderizar mensajes del proveedor. Salvo indicación contraria, éxito HTTP 200, JSON. Mutaciones internas con origen de la aplicación, JSON de hasta 32 KiB. También aplican 401 unauthorized, 403 forbidden / invalid_origin / restaurant_suspended, 429 rate_limited, 409 operation_conflict y 500 internal_error.
- Admin de plataforma exclusivamente para vínculos y secretos. Para la bandeja y las equivalencias se usa el comercio del contexto activo, roles operator, platform_admin y group_admin con la selección válida. Las estaciones kitchen y bar sólo tienen permiso para consultar las cancelaciones de cocina.

### GET y PUT /api/admin/restaurants/[id]/rappi

`[id]` es el comercio. GET devuelve `{stores: Store[]}`. PUT crea o actualiza una tienda por `storeId` (texto decimal de hasta 40 dígitos o entero seguro, se devuelve texto). Para alta exige `webhookSecret` de 1 a 2048 caracteres. Omitirlo para conservarlo, enviarlo de nuevo para rotarlo. Ninguna respuesta incluye el secreto ni el cifrado. El resto de campos son opcionales. La respuesta PUT es Store.

Store contiene storeId, enabled (true al vincular, false para desconectar sin borrar historia), autoAccept, consumeStock y pollEnabled (los tres false), deadlineMinutes (1–6, por defecto 4), cookingMinutes (1–360, por defecto 15), lastPollAt (ISO o null, sólo lectura). 400 invalid / secret_required, 404 not_found, 409 store_conflict si la tienda ya tiene otro dueño. Para desactivar todo el comercio usar el módulo existente.

### POST /api/webhooks/rappi

Única URL pública de los eventos de esta etapa. Cuerpo JSON UTF-8 de hasta 512 KiB, sin envoltorio. `Rappi-Signature: t=<segundos Unix>,sign=<hex>`. HMAC-SHA256 de los bytes de `t`, un punto y el cuerpo sin reformatear. Comparación de longitud fija en tiempo constante, ±300 segundos según reloj del servidor. Se selecciona el secreto por tienda del cuerpo y se autentica antes de persistir. El tipo se infiere del cuerpo firmado, sin parámetros de enrutamiento.

- NEW_ORDER es un elemento del array de GET orders, con store.internal_id y customer en la raíz y order_detail.order_id. NEW_ORDER_SCHEDULED añade action=scheduled, mantiene las cifras provisionales en cero y no activa cocina. NEW_ORDER_SCHEDULED_CANCELLED usa action=cancelled con order_detail.store_id y order_detail.order_id.
- ORDER_EVENT_CANCEL trae store_id, order_id y uno de los diez códigos de cancelación documentados en Managing User Orders. Otros eventos no se tratan como cancelaciones.
- PING con sólo store_id devuelve exactamente `{"status":"OK","description":"Store on"}` por tienda autorizada. Otros éxitos devuelven 200 vacío, incluidos los duplicados. Cada entrega autenticada reconocida deja un RappiEvent con el original cifrado y el resultado. Ausencia o error de firma, tienda apagada/desconocida o forma no reconocida dan 401 vacío, JSON inválido o detalle inválido 400, exceso 413, fallo de procesamiento 503. No se devuelven identificadores ni diagnósticos.
- El servicio interno `pollStore(storeId)` en src/lib/rappi/receive.ts no tiene ruta ni temporizador. Exige pollEnabled, reserva en PostgreSQL una ventana mínima de 45 s, consulta sólo esa tienda, verifica la tienda de cada respuesta y comparte la deduplicación con el webhook. Devuelve received y failed. GET cambia READY a SENT, por lo que ni siquiera ante timeout se repite automáticamente. El crudo del sondeo es el JSON de cada elemento vuelto a serializar. Ante fallo del lote revisar SENT con el proveedor, cuya ventana publicada es 10 min.

### GET /api/operator/rappi/orders

Devuelve `{orders, now, next}` de tiendas habilitadas. Orden descendente por id local, hasta 50, continuar con `?cursor=<next>` si next no es null. Por defecto devuelve los pendientes vigentes, programados, decisiones en vuelo, aceptados, notificaciones en curso y sincronizaciones pendientes. `?history=1` incluye también listos, expirados, rechazados y cancelados. Las fechas son ISO salvo placeAt, que conserva el texto del proveedor. Calcular el contador con deadlineAt y now. Un pendiente vencido se proyecta como expired al leer y se sella si se intenta decidir tarde. Una operación incierta no se presenta como expiración confirmada.

Cada fila contiene id local de bandeja, storeId, externalId (pedido Rappi), orderId (pedido MESAPAY o null), state, createdAt, updatedAt, deadlineAt, takenAt, readyAt, cancelledAt, rejectedAt, cancellation, rejection, attemptedAt, retryAt, lastError, readyAttempts, cookingMinutes, minMinutes, maxMinutes, consumeStock, deliveryMethod, paymentMethod, restaurantCash, totals, discounts, deliveryDiscount, placeAt e items. Los importes externos conservan las unidades monetarias de Rappi. No sumar discounts dos veces ni asumir que total_order es lo que se liquidará. Los datos de cancelaciones anticipadas pueden ser null. No se envían customer, billing_information, delivery_information, el original ni credenciales.

Cada item lleva name, price, quantity, id, sku, type, combo, comments según disponibilidad, mapped y subitems recursivos. El plato resuelto incluye menuItemId. Las opciones incluyen modifierId y optionLabel. Las equivalencias se calculan al leer antes de la aceptación y se congelan al materializar. Las líneas no mapeadas salen con el nombre y precio de Rappi, marca traducida y sin consumo de receta. El precio de cada topping queda en el árbol, el precio unitario del plato en OrderItem y total_order en la cuenta y pago técnicos. Se conservan descuentos, envío y propina en el registro externo. No se inventa una distribución fiscal para conciliar importes de líneas y cuenta.

### POST /api/operator/rappi/orders/[id]

Usar el id de bandeja, nunca externalId u orderId. Devuelve `{id,state,orderId}`. La interfaz puede enviar los siguientes cuerpos.

- `{"action":"accept","minutes":12}` con entero 1–360, respetando minMinutes y maxMinutes si son positivos. Autoaceptación usa cookingMinutes de la tienda acotado al intervalo.
- `{"action":"reject","rejection":{"reason":"STORE_CLOSED"}}`. En rechazo se envía al proveedor el código como description y el objeto additional_info específico. Los motivos STORE_CLOSED, POS_OFFLINE, POS_INTERNAL_ERROR, INTEGRATOR_ERROR, ORDER_CHARGES_INCORRECT, ORDER_DISCOUNTS_INCORRECT, OUTSIDE_DELIVERY_AREA y CUSTOMER_INFO_INCORRECT usan objeto vacío por defecto.
- Para ITEM_STOCKOUT e ITEM_NOT_FOUND agregar en rejection `additional_info: {items: string[], identity_type}`. Para DELIVERY_METHOD_NOT_SUPPORTED usar `{received_value: string, available_options: string[]}`. Para ORDER_TOTAL_INCORRECT usar `{received_value: number, expected_value: number}`. Para ITEM_PRICE_INCORRECT usar `{offending_items: [{identifier, identity_type, received_value, expected_value}]}`. identity_type admite SKU, RAPPI o el literal de ejemplo RAPPI/SKU. No ofrecer apagar artículos por separado.
- `{"action":"ready"}` sólo si Rappi habilita notificación manual. Un éxito es terminal. Hasta tres intentos reservados, incluido un timeout. No repetir en segundo plano.
- `{"action":"sync"}` sólo para taken. Reintenta la transacción local sin repetir take.

Errores 400 invalid / invalid_minutes, 404 not_found, 409 conflict / expired / ready_limit, 502 rappi_auth / rappi_refused / rappi_uncertain, 503 rappi_not_configured / sync_required. Tras error o conflicto refrescar antes de ofrecer otra acción.

### Estados, recuperación y avisos

- scheduled → pending al llegar NEW_ORDER. El plazo corre desde la primera recepción real. Duplicados no lo renuevan. La clave única es la tienda vinculada y el identificador de Rappi.
- pending → taking → taken → accepted. Primero se reserva el intento en PostgreSQL. El HTTP transcurre fuera del bloqueo. El 200 de take queda durable como taken antes de crear cuenta, ronda, líneas, pago y vínculo en una segunda transacción. Sólo después se encola impresión según flags existentes. Si falla la transacción, la bandeja ofrece sync. No hay segunda cuenta.
- pending → rejecting → rejected. accepted → notifying → ready. Un rechazo HTTP definitivo restaura el estado accionable si queda tiempo. Si se pierde la respuesta del take o reject se conserva la dirección del intento y el error. Tras 60 s se permite repetir manualmente sólo la misma decisión y minutos o motivo mientras siga vigente. Un intento en vuelo o incierto que vence requiere conciliación con Rappi. Nunca interpretar una transición inválida como confirmación. No hay un endpoint documentado que resuelva inequívocamente una aceptación perdida.
- Una cancelación gana frente al NEW_ORDER tardío y al HTTP en vuelo. Conserva la historia y marca cancelled en la bandeja, cuenta y ronda y cancelledAt en los ítems. No simula devolución, nota crédito ni reposición de inventario. El pago técnico aprobado permanece como constancia de la aceptación. El canal de ventas sólo considera cuentas pagadas no canceladas.
- Consumir el SSE existente `/api/tenant/[slug]/events`. `rappi.updated` lleva rappiOrderId, sin datos personales. Al materializar se emite order.updated. Al cancelar una ronda se emite order.round_cancelled con orderId, roundId y reason. El tablero actual refresca y retira la ronda. Para el aviso explícito de la futura interfaz consultar GET /api/operator/rappi/cancellations, que devuelve `{cancellations}` con las últimas 50 cancelaciones materializadas y sus externalId, orderId, cancelledAt, cancellation, store.storeId, order.shortCode y order.items con station, nameSnapshot, qty. No incluye pedidos cancelados antes de cocina.

### GET, PUT y DELETE /api/operator/rappi/mappings

GET devuelve `{mappings, menu}`. El menú incluye id, name y modifiers normalizados. PUT recibe `{kind, by, value, menuItemId, modifierId?, optionLabel?}` y devuelve la fila actualizada con id. kind es product o topping. by es id, sku o name, en ese orden de precedencia de búsqueda, con coincidencia exacta tras recortar espacios. Para topping son obligatorios el grupo y la etiqueta vigentes del plato destino. La clave de producto es por comercio y la de topping se distingue además por el plato. DELETE `?id=<id>` devuelve `{ok:true}`. Errores 400 invalid / invalid_modifier y 404 not_found. Los cambios no alteran pedidos ya materializados.

## Simulación local

Usar únicamente una base aislada con migraciones aplicadas. Para el servidor local configurar DATABASE_URL de prueba, MESAPAY_SECRET_KEY hex de 32 bytes y RAPPI_MODE=mock. En un comercio de prueba activar el módulo y vincular una tienda con PUT de plataforma. El simulador no configura ni activa comercios.

```sh
export RAPPI_SIM_PORT=3300 RAPPI_SIM_SECRET='secreto-de-prueba'
node scripts/rappi-simulate.mjs sandbox 900105814 40001
node scripts/rappi-simulate.mjs reference 900105814 40002
node scripts/rappi-simulate.mjs cancel 900105814 40001
```

Destino fijo 127.0.0.1, sin redirecciones. También acepta ping, cash, scheduled y unschedule. Repetir id reproduce un duplicado. Para liberar un programado emitir sandbox con el mismo id. Los dos JSON de integration/fixtures/rappi son ejemplos públicos del portal, no pedidos de comercios. La integración automatizada ejecuta también el script con puerto efímero y el receptor real en proceso.

## Política provisional y referencias

`src/lib/rappi/policy.ts` mantiene apagados invoice, journal, shift, summary y taxes. Se excluyen tanto issueInvoiceOnPaid como la emisión manual de tirilla, los asientos de venta y de consumo, libro y PYG, pagos del turno y cierre diario, métricas de Resumen (incluidas las cancelaciones del día) y las bases de Impuestos. El efectivo restaurantCash (marketplace o pickup más cash) queda señalado para revisión sin sumarse al cajón. Análisis de ventas permite separar canal y método rappi y conserva históricos. Inventario requiere consumeStock en la tienda al aceptar y módulos inventory y recipes. El precio del salón no reemplaza el precio recibido.

Fuentes primarias consultadas en copias locales del portal del 18 de diciembre de 2026:

- [Webhook Events](https://dev-portal.rappi.com/en/webhook-events/) y [Webhooks API](https://dev-portal.rappi.com/en/api-reference/webhooks/). La tolerancia, la unidad del timestamp y la clave de deduplicación son supuestos locales. Validar si cada suscripción requiere un secreto distinto. Esta etapa usa uno por tienda.
- [FAQ](https://dev-portal.rappi.com/en/frequently-asked-questions/) indica 4 minutos y [Managing User Orders](https://dev-portal.rappi.com/en/managing-user-orders/) indica 6. Confirmar tiempos de reintento, entrega fuera de orden, zona horaria y reglas de homologación.
- [Managing User Orders of Rests API](https://dev-portal.rappi.com/en/managing-user-orders-rests-api/) y [Orders](https://dev-portal.rappi.com/en/api-reference/orders-rests-api/) para las rutas por tienda, tiempos de cocina, cancel_type y avisos de listo. Confirmar identity_type, montos de combos y cantidad de toppings por unidad. [Integration Standards](https://dev-portal.rappi.com/en/integration-standards/) indica 45 s frente a las sugerencias de la FAQ.
- [Authentication](https://dev-portal.rappi.com/en/api-reference/authentication/) y [dominios](https://dev-portal.rappi.com/en/api-reference/content/). Se usa expires_in y una renovación ante 401, barra final en login y x-authorization Bearer según ejemplos. El plazo textual de una semana contradice el ejemplo de 86400 s.
- [Ejemplo de referencia](https://dev-portal.rappi.com/en/api-reference/orders/) y [Sandbox](https://dev-portal.rappi.com/en/api-reference/sandbox/). La posición de store y customer sigue los JSON. Se preservan descuentos cofinanciados en dos filas y métodos abiertos. Validar país, moneda, cargos, propinas, comisiones, facturación, retenciones, cancelaciones con cargo y efectivo con Rappi y el contador antes de tocar los interruptores.
