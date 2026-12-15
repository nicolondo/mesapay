# Conexión de WhatsApp del propietario

Un servicio Node separado de Next mantiene una sola sesión de la plataforma.
Funciona con el agente apagado. Sólo importa conversaciones individuales y
envía texto. Sólo marca leído el último entrante justo antes de responder
con el agente. Al conectar mantiene la presencia fuera de línea. El QR sólo se entrega al propietario por el flujo de vinculación.

## Instalación manual

Antes de activar la unidad, comprobar que la release incluye el árbol
`src/worker`, `src/lib` con los tres Markdown de conocimiento, `src/content/help`,
`src/i18n`, `tsconfig.json`, Prisma Client generado y `tsx`
(es una dependencia de desarrollo, debe conservarse en la release). Usar Node
22 con soporte para `--import tsx` y aplicar las migraciones de la release.
El usuario `deploy` debe poder leer la release. systemd carga
`/opt/mesapay/shared/.env.production` con la misma `DATABASE_URL` y
`MESAPAY_SECRET_KEY` que la aplicación. No imprimir ni ejecutar ese archivo.
Cambiar la clave sin migrar los datos impide recuperar la sesión y los chats.

Desde la raíz de la release, como operador autorizado, ejecutar

```bash
sudo install -m 0644 docs/whatsapp/mesapay-whatsapp.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now mesapay-whatsapp.service
systemctl status mesapay-whatsapp.service
journalctl -u mesapay-whatsapp.service -n 50 --no-pager
```

El arriendo dura 30 s. Se renueva cada 10 s junto con el latido. Sin arriendo
el proceso termina sin abrir el socket. Al cambiar el destino real de
`/opt/mesapay/current` sale con código 0 y systemd arranca la nueva release.
`WHATSAPP_CURRENT_PATH` permite vigilar otro enlace. Si la ruta no existe al
arrancar, la vigilancia queda desactivada. SIGTERM y SIGINT cierran con
`end` y conservan la sesión. Para mantenimiento usar `systemctl stop`.

## Vinculación y diagnóstico

El panel del propietario controla `WaConnection.desiredState`. Es una entrega
separada. Para vincular, solicitar `connected`, esperar `pairing` y escanear
el QR vigente desde Dispositivos vinculados del teléfono. El QR se cifra y
caduca en 20 s. Se borra al abrir la sesión. Para volver a vincular, pedir
`disconnected`, esperar la desconexión y después solicitar `connected`.
La desconexión explícita intenta revocar el dispositivo con `logout()`, borra
todas las claves locales y apaga el agente. Si figura `logout_failed`,
comprobar y retirar el dispositivo también desde el teléfono.

Seguir `wa:state` en el journal y consultar `lastHeartbeatAt` y `lastError`.
`wa:ignored` cuenta direcciones no admitidas por categoría. No habilitar
trazas de protocolo, SQL ni volcados de credenciales para diagnosticar.

| Cierre | Efecto y actuación |
| --- | --- |
| 401 | `logged_out`. Se purgan las claves y se detienen los reintentos. Volver a vincular desde el teléfono. |
| 440 | `connection_replaced`. Detener la otra instancia, revisar Dispositivos vinculados y solicitar desconexión antes de volver a vincular. |
| 405 | `wa_web_version_rejected` (versión de WhatsApp Web rechazada). Revisar la compatibilidad y el acceso a la versión web antes de volver a vincular. |
| 515 | El proceso recrea de inmediato el socket con las claves persistidas. Es habitual al vincular. |
| 408 o red | `network_retry`. Reintento exponencial con variación aleatoria. Revisar conectividad si persiste. |

440 y 405 permanecen en error incluso si se reinicia el proceso. La versión
web se consulta con límite de 5 s, se conserva 6 h y se invalida con 405.
Ante fallo se usa la última versión disponible o la incluida en Baileys
y se vuelve a consultar tras 5 min en una nueva conexión.

## Historial e identidad

El navegador de escritorio pide historial ampliado. Cada evento
`messaging-history.set` se prepara en una transacción, en bloques cifrados de
hasta 25 mensajes por identidad en `WaHistoryBatch`. El consumidor trabaja
aparte del tráfico en vivo y elimina cada bloque sólo al completarlo. Si se
interrumpe, repite el bloque sin duplicar mensajes. La garantía comienza al
confirmar la transacción de recepción. Si se pierde el proceso antes de ese
punto, el historial depende de que WhatsApp vuelva a entregarlo. De los
adjuntos se guardan el tipo y el pie de foto; sólo las notas de voz, los
audios y las imágenes se descargan (ver «Notas de voz e imágenes»).

Una exclusión también borra los bloques pendientes de los alias conocidos.
Los conflictos de número y LID conservan el vínculo anterior, marcan
`identityConflictAt` y guardan el mensaje por el JID primario. Revisar la
identidad antes de responder. Los mensajes propios en vivo sin id de la
cola pausan el agente y cancelan los envíos pendientes del chat.

## Notas de voz e imágenes

Para audios (`ptt` o no) e imágenes, el transporte añade a `WireMessage` la
referencia de descarga de WhatsApp (`mediaKey`, `directPath`, `url`, hashes,
tipo, tamaño, duración). Viaja cifrada en los bloques de historial y, al
registrar el mensaje, se guarda cifrada en `WaMedia.refEnc` (1:1 con
`WaMessage`, `ON DELETE CASCADE`). Vídeos, documentos, stickers y ubicaciones
siguen siendo sólo una etiqueta. El agente tampoco cambia: ve `[audio]` o
`[imagen]` y no hay transcripción.

El worker descarga en un bucle propio (`src/worker/whatsapp/media.ts`), nunca
en la cola de eventos: una descarga a la vez, como máximo una cada 1,5 s y
sólo con la sesión abierta. Orden (`WaMedia.lane`): primero lo recibido en
vivo (lo más reciente antes), luego lo pedido a mano desde el hilo y por
último el historial, del más reciente al más antiguo y como mucho uno cada
6 s. Del historial sólo se descarga solo lo de los últimos 30 días; lo
anterior queda `on_demand` con su referencia y el dueño lo pide con
«Descargar audio/imagen» (`POST …/media`, `{ "action": "download" }`).
Techo de 2 GB para lo guardado: al alcanzarlo el historial pendiente pasa a
`on_demand` y Ajustes lo avisa; lo vivo y lo pedido siguen.

Cada intento reclama la fila (`attempts`, `claimedAt`) y sólo ese intento
puede escribir el resultado; tras un corte el siguiente arranque libera lo
reclamado sin duplicar nada. Errores transitorios: hasta 5 intentos con espera
exponencial (30 s … 1 h) y después `download_failed`. Topes: audio 16 MB,
imagen 8 MB (`too_large`, cortando la descarga al superarlo; un tamaño
declarado mayor nunca llega a la base). Tipos permitidos:
`audio/ogg|mpeg|mp4|aac|amr` e `image/jpeg|png|webp`; cualquier otro queda
`unsupported` sin descargarse. Un dato inesperado de un mensaje deja ese medio
`unsupported` (savepoint) sin abortar el mensaje ni el lote de historial.

Si WhatsApp responde 404/410: el historial nunca pide nada al teléfono y queda
`on_demand`. Lo vivo y lo pedido piden **una** resubida (`reuploadedAt` se
guarda antes), con tope global de 20 por hora (si no, `on_demand` /
`retry_later`) y 30 s de plazo. El adaptador no usa `updateMediaMessage`
(espera `messages.media-update` sin plazo y deja el listener puesto): envía
la misma solicitud con `sendNode` y retira su listener al terminar o vencer.
Si falla o vuelve a faltar, `expired`. Al terminar se borra `refEnc` y el
archivo queda en `dataEnc` (BYTEA, AES-256-GCM con `MESAPAY_SECRET_KEY`, mismo
formato iv+tag+datos). Al desvincular, lo no descargado pasa a `unlinked` sin
referencia; revincular la misma línea la vuelve a adjuntar.

Excluir el chat, fusionar alias (gana el archivo ya descargado) y purgar
historial borran los archivos con sus mensajes. Un mensaje eliminado por el contacto pierde también su archivo. El
panel lo sirve en `GET /api/admin/whatsapp/chats/:id/messages/:messageId/media`
(guardia común, `no-store`, `nosniff`, nombre fijo, Range/206 para Safari) y
el hilo nunca selecciona `dataEnc`.

Los mensajes importados antes de esta función no tienen referencia y el panel
los muestra como no disponibles. Al volver a vincular, WhatsApp reenvía el
historial: `recordMessage` encuentra el mensaje por
`(chatId, fromMe, waMessageId)` y le añade la referencia, que entonces se
descarga si WhatsApp aún conserva el archivo (o queda a pedido si tiene más
de 30 días). Un fallo `expired`, `download_failed`, `retry_later` o
`unlinked` se reintenta con la referencia nueva; `too_large` y `unsupported`
no.

## Acuses y envíos inciertos

Referencias en `node_modules/baileys/lib`, versión fijada 7.2.2.

* `Utils/generics.js:135-149` genera el formato V2. La cola guarda el
  equivalente de `generateMessageIDV2(undefined)` antes del primer intento.
* `Types/Message.d.ts:311-313` admite `messageId`. En
  `Socket/messages-send.js:2003-2016,2085-2099` las opciones sustituyen el
  id por defecto y el envío usa el id resultante.
* `Socket/messages-send.js:1436-1446,1577-1592` permite reutilizar un id,
  resuelve el envío de texto tras escribir al socket y puede generar un
  evento propio sintético. Ese evento se desactiva. El código no garantiza
  deduplicación en el servidor.
* `Socket/messages-recv.js:2090-2105,2183` procesa el acuse del servidor.
  Para texto individual se observa directamente `CB:ack,class:message`
  sin error, además de ecos y estados confirmados.

Tras indicar escritura se vuelve a comprobar el arriendo y el estado del
chat. Sólo se reintentan fallos inequívocos previos al envío. Una vez que
se intenta escribir, un fallo o 20 s sin acuse dejan la fila en
`uncertain`. Al reiniciar se comprueba si ya hay un mensaje propio con el
mismo id en el chat. Con eco se marca `sent`. Sin eco y con marca de escritura queda `uncertain`.
Un acuse tardío todavía puede confirmarla. Nunca reencolar automáticamente
una entrega dudosa. El dueño debe revisar el teléfono antes de decidir si
envía un mensaje nuevo.

## Operación después de un cierre terminal

La unidad requiere como mínimo Node 20.6 para cargar tsx con `--import`.
Se probó con Node 22. Durante la primera sincronización completa vigilar
`systemctl show mesapay-whatsapp -p MemoryCurrent -p MemoryPeak -p MemoryMax`.
El límite de 1 GiB debe revisarse con el volumen real del teléfono.

El panel solicita la desvinculación con `requestDisconnect()`. Con arriendo
vigente devuelve `requested` y debe esperar `disconnected`. Con arriendo
vencido invalida la época, purga las claves y devuelve `disconnected`.
Si aparece `logout_failed`, retirar el dispositivo también en el teléfono.

* 403 (`forbidden`) y 411 (`multidevice_mismatch`) son terminales como
  440 y 405. Resolver el bloqueo, incompatibilidad o conflicto antes de
  reintentar. No basta con reiniciar el servicio.
* `auth_error` conserva las claves. Revisar almacenamiento y clave de cifrado.
  Tras corregir la causa, el dueño puede volver a intentar la sesión sin
  borrarla. `worker_failed` señala un fallo interno del proceso.
* `pairing_expired` deja la sesión desconectada hasta una nueva orden.
  Para reintentar explícitamente en cualquiera de estos estados usar
  `writeConnection({ desiredState: "connected", status: "connecting", lastError: null, qr: null })`.
  Si se quiere una sesión nueva, desvincular antes.

Al recuperar una fila en envío, la ausencia de `socketWriteAt` indica que
sólo se había reclamado y puede volver a la cola. La marca se confirma
inmediatamente antes de llamar a Baileys. Un corte entre ambos pasos es
ambiguo. Los rechazos 463 y 479 son fallos definitivos, sin reintentos.

`WA_DISCONNECT_PENDING` indica que el panel debe esperar a que se borre
`disconnectRequestedAt`. No sobrescribir la orden. Un fallo transitorio de
almacenamiento (`auth_failed`) permite volver a abrir al reiniciar.
`auth_error` se reserva para claves corruptas o que no se pueden descifrar.

Baileys 7.2.2 emite el cierre antes de destruir el búfer
(`Socket/socket.js:960-969`, `Utils/event-buffer.js:61-81,189`).
Se fuerza su vaciado en ese evento y antes del cierre local. Durante la
parada se agrupan los entrantes pendientes en bloques cifrados marcados
como tráfico en vivo. Se procesan con prioridad al arrancar. Los 90 s de
systemd dejan margen para completar estas escrituras.

### Recuperación de incidentes

El proceso pausa la lectura de red al acumular 128 mensajes, cifra el
excedente de la trama en curso en bloques de hasta 128 y lo guarda de
inmediato. El adaptador de Baileys 7.2.2 usa la instancia de ws expuesta en
`WebSocketClient.socket` para la contrapresión. Revisar este acceso al
actualizar la biblioteca. Los pendientes en vivo se ordenan por hora de
envío antes de permitir nuevas respuestas. El panel puede ocultar mensajes
con `WaMessage.revokedAt` y mostrar un aviso si aumenta el contador acumulado
`WaConnection.failedBatchCount`. Los bloques ilegibles quedan cifrados con
`failedAt`, fuera de la cola. Revisar la clave de cifrado y las copias antes
de rehabilitarlos.

Los fallos de almacenamiento de claves aplazan la apertura del siguiente
socket 10, 30, 90 y 270 segundos. El quinto deja `auth_retry_exhausted`.
Revisar disco y PostgreSQL antes del reintento explícito del panel descrito
arriba. Un latido con 30 segundos de sesión abierta reinicia el contador.
Si PostgreSQL no acepta ninguna escritura tampoco puede guardar el contador.

La baja pendiente conserva el bloqueo de escritura de claves. En 7.2.2
`Socket/socket.js:600-629,1255-1298` captura el error al subir preclaves y
emite `open`. El envío de `remove-companion-device` en las líneas 1033–1056
usa el identificador de las credenciales existentes. Si no se logra abrir
o enviar la orden, el aviso local es `logout_failed`.


## Agente y CRM

El agente necesita `ANTHROPIC_API_KEY`, interruptor global, modo de venta
o soporte, identidad sin conflictos y presupuesto diario positivo. El
presupuesto inicial es de 300 ejecuciones diarias. El valor cero desactiva los turnos nuevos. Al activarlo, revisar que el dueño puede
compartir con el proveedor los últimos 60 mensajes y la ficha comercial.
La activación con número disponible vincula o crea un prospecto. El CRM
recibe recuentos por sesión de seis horas de inactividad, sin copiar la
conversación. Las notas solicitadas por herramienta se guardan como notas
de CRM. La notificación push al dueño requiere una suscripción y VAPID
configurado.

El panel traduce los escalados automáticos por `WaChat.escalationCode`.
Sólo una nota del modelo se cifra en `escalationNoteEnc`. En escalados
automáticos ese campo queda nulo. Una respuesta no válida, rechazada o
incompleta usa `invalid_response`, salvo que el bloqueo sea por importes
o plazos (`pricing`).

`WHATSAPP_AGENT_MODEL` por defecto usa `claude-opus-5-5`. El esfuerzo sale
de `WaAgentSettings.effort` y empieza en `medium`. `WHATSAPP_OWNER_LOCALE`
admite es, en o pt para textos del CRM y avisos, con español por defecto.
La firma `agentName` se reduce a una línea de hasta 60 caracteres sin
controles. El idioma del cliente se deduce de su conversación. El horario usa
`businessHours` con `{"start":"07:00","end":"22:00","timeZone":"America/Bogota"}`
por defecto. La cuota se renueva a medianoche de Bogotá. El límite horario
por chat cuenta las ejecuciones de la última hora. La sexta respuesta en
diez minutos, con los ajustes por defecto, se sustituye por un escalado (`reply_limit`).

Para las escrituras en bloque, seguir el orden de `store/locks.ts`. En una
exclusión masiva reservar `lockHistoryPurge(tx)` antes de los chats. Para
activar el agente con alta en el CRM, usar `lockCrmPhones(tx, ids)` antes
de bloquearlos. `storeTransaction(fn, options?)` o `withConflictRetry(fn)`
en `store/retry.ts` reintentan la transacción completa hasta tres intentos.
Si el llamador proporciona `tx`, le corresponde el reintento exterior.
Las llamadas al modelo, el socket y las notificaciones quedan fuera.

El panel consulta `agentAvailability(chatId, tx?)` en
`src/lib/whatsapp/agent/availability.ts`. Devuelve `dailyBudget` (`ok`,
`zero` o `exhausted`), `dailyResetAt`, `hourly` y `loop`. Ambas ventanas
incluyen `blocked` y `blockedUntil`. Si el límite vale cero, el bloqueo
no vence. También devuelve `outsideHoursUntil`, `paused`, `sessionOpen`,
`agentEnabled` y `ownerReady`. Se inicializan los ajustes predeterminados
si faltan, sin reservar presupuesto. La disponibilidad es informativa y
se combina con el modo, la identidad y el estado del chat. Los límites
se vuelven a comprobar al reclamar cada turno.

En `src/lib/whatsapp/store/connection.ts`, `writeConnection(data, tx?)`
incluye el cambio y sus cancelaciones en la transacción del panel.
El worker usa `writeConnection(data, epoch)` para exigir el arriendo.
El interruptor global sólo admite activación sobre una sesión abierta
sin orden de baja. `writeConnection({ agentEnabled: true })` devuelve un
error `WA_DISCONNECT_PENDING` durante la desvinculación o
`WA_CONNECTION_NOT_OPEN` sin conexión. Un despliegue, la pérdida del
arriendo, un 515, un corte de red, `worker_failed` y los reintentos de
`auth_failed` conservan la decisión del dueño y la cola. Hasta recuperar
`open` no se ejecutan turnos ni se envían mensajes. Al volver se procesan
los turnos pendientes con el horario, los límites y el presupuesto vigentes.

A partir de treinta minutos de espera, el contexto del operador incluye
la antigüedad real y la hora local del último mensaje del cliente. El plazo
para escalar empieza cuando se podía responder al primer mensaje pendiente,
tras la agrupación y la siguiente apertura si correspondía. Si desde entonces
pasan más de doce horas, se escala al dueño con código `stale_inbound` sin enviar
nada al cliente. Los reintentos y los reinicios conservan ese plazo.
Los mensajes de antes de activar el agente quedan fuera del turno pendiente.

La desvinculación, la pérdida de la sesión que exige otro QR y los errores
terminales (401, 403, 411, 440, 405, `auth_error`, `auth_retry_exhausted`
o `pairing_expired`) apagan el agente y cancelan sus envíos pendientes.
Se conservan los mensajes manuales en cola.

Tanto el teléfono como `enqueue` con autor `owner_panel` pausan la
automatización del chat. `pauseHoursAfterHuman` en cero o nulo requiere
reanudación explícita. Un valor positivo permite volver a responder a
nuevos mensajes cuando vence el plazo. Las pausas manuales, los conflictos
de identidad, la exclusión, el escalado y el opt-out requieren intervención.
Para probar con clientes simulados y estimar costes ver
[el evaluador](../../evals/whatsapp/README.md).

Cada petición del agente dispone de 90 segundos y hasta 16.000 tokens de salida.
Dentro de una ejecución se reintentan hasta dos veces los fallos de red,
429 y 5xx transitorios. Si la ejecución falla, el turno sigue pendiente.
El planificador de PostgreSQL espera 10 y 30 segundos, respetando el
horario, antes del segundo y tercer intento del mismo turno. Los reinicios
conservan este límite por mensaje entrante. Tres fallos de ejecución
escalan al dueño con código `failed_reply`, sin enviar al cliente. Si el presupuesto
o el límite por hora impiden reintentar, el resultado es `budget` y el
chat queda inactivo sin escalado. Al agotar el presupuesto diario global,
el dueño recibe como máximo un aviso por día de Bogotá. Cada mensaje nuevo
tiene su propio límite de intentos. El evaluador realiza una sola ejecución
por caso y registra el fallo sin trasladar el reintento a otro caso.

El ajuste `markReadOnReply` está activo inicialmente. La confirmación se
solicita después de la última comprobación del envío, únicamente para la
primera parte y sin esperar la red. WhatsApp no garantiza que ambas
operaciones tengan éxito juntas. Una baja cancela las propuestas y la
cola del agente, permite una sola confirmación fija validada sin marcar
leído y conserva el bloqueo hasta que el dueño lo levante.

El nombre provisional del prospecto creado desde WhatsApp se puede
completar una sola vez mientras siga siendo el original. Las diferencias
entre datos nuevos y existentes generan una nota con los nombres de los
campos, sin copiar los valores aportados. El agente puede registrar hasta
tres notas comerciales por ejecución y seis por chat y día de Bogotá,
incluida la de discrepancias. Los avisos de escalado son independientes.

## Seguimientos de soporte

Por defecto están apagados. El panel puede editar dos campos de
`WaAgentSettings`. `followUpDays` acepta de cero a tres enteros de 1 a 365.
Se conserva el orden y se permiten repeticiones. `[]` o una lista inválida
desactivan los seguimientos. `followUpNeedsApproval` es booleano y empieza
en `true`. Guardar ambos exclusivamente con
`await updateFollowUpSettings(tx, { followUpDays, followUpNeedsApproval })`
dentro de `storeTransaction`, antes de bloquear chats. Ambos campos son
opcionales. Cualquier cambio en la lista inicia otra espera completa en
soporte y cancela propuestas y envíos de seguimiento pendientes sin escribir.
Repetir la lista o cambiar sólo la aprobación conserva las fechas.

Aplicar la migración `20261215220000_whatsapp_followup_safety`
antes de desplegar el worker. Los chats existentes empiezan a contar desde
esa migración como mínimo.

Cada intervalo se cuenta en días de 24 horas a partir de la fecha más
reciente entre el último mensaje de cualquiera de las partes y
`WaChat.followUpAnchorAt`. PostgreSQL fija esa fecha al asignar soporte
(incluso en bloque), salir de pausa o escalado y resolver un conflicto de
identidad. El almacén la actualiza al encender el agente, también después de
revincular. Los reinicios y las reconexiones transitorias la conservan.
Importar mensajes antiguos no acorta la espera. El panel no escribe esa
fecha ni reinicia el contador al reanudar.

Con `[3, 7]`, tras tres días de silencio se
prepara una pregunta. Si se aprueba y sale dos días después, la segunda debe
esperar siete días desde el envío. Al agotar la lista se espera al cliente.
Una respuesta suya reinicia el ciclo y cancela cualquier seguimiento pendiente,
incluso si ya fue aprobado y sigue en la espera de tecleo. Rechazar una
propuesta cierra el ciclo hasta otro entrante.

El planificador da prioridad a los turnos entrantes. Sólo atiende chats
individuales en soporte, activos y sin bloqueos, con un mensaje del cliente
conservado, incluido el historial. `WaChat.nextFollowUpAt` es la primera
fecha posible, sujeta al horario y a los límites. Puede estar vacía mientras
se espera aprobación, al agotar el ciclo o antes del primer barrido.
`followUpCount` cuenta intentos de contacto que alcanzaron la escritura
en el socket, incluso si se perdió el acuse. Se registra junto con
`socketWriteAt` para evitar duplicados tras un reinicio.

El mismo agente redacta una pregunta de hasta 240 caracteres sin herramientas.
El validador y el juez revisan el texto. Si falla tras una regeneración o
se interrumpe el turno, se reserva otro intervalo sin escalar ni notificar.
El panel identifica estos mensajes por `WaOutbox.agentRun.trigger = followup`.
El resultado `replied` indica que se preparó el texto. El estado de la cola
distingue `proposed`, `queued` y `sent`. No se marca la conversación como leída.

Tres errores HTTP 4xx no reintentables del agente o del juez detienen las
nuevas generaciones de seguimiento para todo el buzón. Un fallo temporal
conserva el contador. Una respuesta válida lo reinicia, aunque el juez
rechace el contenido. Los turnos entrantes siguen activos sin avisos por chat.
En Ajustes leer `WaAgentSettings.followUpApiFailures` (contador desde cero)
y `followUpBlockedAt` (fecha UTC o `null`). Mostrar el código de
`await followUpApiStatus(settings)`. El estado normal es `ok`. Ante
`api_4xx`, corregir la causa y levantar el bloqueo con una acción explícita
que llame a `resetFollowUpApiFailures(tx)` dentro de la transacción del panel.
Esto reinicia la espera y cancela los seguimientos pendientes igual que
cambiar la lista. Si falta o está deshabilitado `wa_anchor_follow_up`,
el worker registra `missing_trigger` al arrancar y bloquea generación y envío.
El panel obtiene ese mismo código consultando PostgreSQL. Restaurar el
disparador de la migración antes de usar los seguimientos.
Estas funciones se exportan desde
`src/lib/whatsapp/agent/followUpPolicy.ts`. Los dos campos son internos
y no se aceptan como parte del formulario de ajustes.

Cada ejecución consume el presupuesto diario compartido, que conserva
su corte de Bogotá. Los límites propios de 20 generaciones y 20 envíos
se reinician a medianoche en `businessHours.timeZone` (Bogotá por defecto).
Las generaciones y las salidas se espacian por separado entre 5 y 10 minutos
como mínimo, con variación derivada del identificador aleatorio anterior.
Así se distribuyen tanto los vencidos tras una caída como las aprobaciones
en bloque. No hay controles del panel para estos límites.

## Revisión de las respuestas

El filtro local comprueba la forma, los enlaces y los marcadores monetarios
literales de la ficha y los datos aprobados. El juez independiente recibe
la candidata, hasta cinco mensajes del contacto y las tres últimas respuestas
enviadas por el dueño o el agente en el turno de usuario. Las respuestas
previas permiten entender asentimientos y referencias, pero no autorizan
condiciones. Sólo la ficha y los datos aprobados sirven de respaldo. Revisa el
sentido de las condiciones comerciales, las promesas y las funciones.
Usa la misma clave de API y una caché de una hora propia del modelo.
`WHATSAPP_JUDGE_MODEL` toma por defecto `claude-haiku-5-5`, con esfuerzo
`low`, 4.000 tokens de salida y 30 segundos por petición. Los errores de
red, 429 y 5xx transitorios admiten hasta dos reintentos.

Un fallo en cualquiera de las capas permite una única regeneración.
El rechazo, el truncamiento, una respuesta inválida y un error del juez
cuentan como bloqueo. Si la segunda candidata tampoco pasa, se escala
sin enviar. Antes de encolar se vuelve a comprobar si intervino el dueño.
La baja usa una confirmación fija y no llama al juez.

La cuota cuenta una ejecución por turno reclamado, incluida la revisión.
En `WaAgentRun`, `judgeCalls` cuenta candidatas sometidas al juez,
`judgeVerdict` y `judgeReason` guardan la última decisión. El consumo
se suma por separado del agente. `validationTrace` conserva sólo los
códigos de los bloqueos locales y de cada decisión del juez en orden.
