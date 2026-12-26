# Respaldos de MESAPAY

Hay **dos capas** y no son intercambiables:

| Capa | Qué | Cuándo | Dónde queda | Retención | Quién restaura |
| --- | --- | --- | --- | --- | --- |
| **Copia por comercio** (app) | Snapshot JSON de todas las tablas del comercio | manual (Configuración → Copias de seguridad) y automática 04:00 | tabla `RestaurantBackup`, en la misma base | 7 días | el dueño del comercio, desde el panel |
| **Respaldo de desastre** (VPS) | `pg_dump` completo de la base + `tar.gz` de los uploads | 03:30 | `/var/backups/mesapay/` | 14 días | nosotros, a mano, con `pg_restore` |

> La copia por comercio vive **dentro** de la base que respalda. Si se pierde
> el disco del VPS se pierde con ella. Es un "deshacer" del comercio (cargó
> mal una carta, borró un mes de asientos, importó insumos dos veces), no un
> respaldo ante la pérdida del servidor. Para eso está la segunda capa.

## 1. Copia por comercio (dentro de la app)

Código en `src/lib/backups/`:

- `tables.ts` — **qué se respalda**. La lista sale del DMMF de Prisma, no se
  escribe a mano: entra todo modelo con `restaurantId` y todo hijo colgado de
  uno de esos por una relación obligatoria (`OrderItem → Order`,
  `JournalLine → JournalEntry`, `PurchaseOrderItem → PurchaseOrder`, …). **Un
  modelo nuevo con `restaurantId` entra solo**, sin tocar nada. Lo único
  manual es `EXCLUDED_MODELS`, y cada exclusión lleva su porqué:
  - `RestaurantBackup` (no se respalda a sí mismo), `PlatformEvent` (log
    regenerable y enorme);
  - sesiones y tokens (`DinerSession`, `DinerMagicLink`,
    `PasswordResetToken`, `PushSubscription`);
  - acceso y plataforma (`User`, `MembershipPayment`, `BillingSubscription`,
    `CommissionEntry`, `CrmLead`, `AuditEvent`);
  - credenciales y alta de pagos (`KushkiDocument`, `KushkiWebhookEvent`,
    `DianConfig`).
- `storage.ts` — crea las copias manuales, automáticas y previas a restaurar.
  Recorre cada tabla por clave primaria en una transacción `REPEATABLE READ`.
  Lee por cursor hasta 32 filas por consulta, 4 para documentos con
  binarios o QR de Bre-B. Se conserva la representación de las filas de v1
  (fechas ISO, Decimal/BigInt como string, Bytes en base64, Json tal cual).
- `reader.ts` — comprueba comercio, versión y cobertura sin traer el documento
  completo a Node. PostgreSQL descomprime el JSONB una sola vez al consultar
  la cabecera. El lector usa cursores tanto para v1 como para v2.
  La restauración bloquea la misma revisión de la copia que se validó. Si la
  fila desapareció o cambió, aborta antes del borrado.
- `restore.ts` — la restauración, en **una transacción** (timeout 10 min):
  1. la copia tiene que ser de ese comercio;
  2. **guardia de cobertura**: si hoy existe una tabla del comercio que la
     copia no trae, aborta con `backup_missing_tables` (nombrando cuáles).
     Nunca se restaura a medias — esa tabla se borraría sin reinsertarse;
  3. guarda una copia `pre_restore` del estado actual, ANTES de tocar nada;
  4. pone `SET LOCAL app.restoring = '1'`: los triggers de negocio
     (`reserve_payment`, `order_event`) salen temprano con ese GUC (migración
     `20260918000100_restore_bypass_triggers`). El snapshot es consistente
     por construcción y esos triggers están hechos para operaciones
     incrementales, no para recargar un estado completo. El GUC muere con la
     transacción (nada que revertir, un fallo no deja nada colgado), no toma
     locks de tabla ni exige superusuario. Las FKs y los CHECK siguen
     activos — si un CHECK falla, la copia trae una fila inválida y debe
     abortar;
  5. borra hijos→padres, inserta padres→hijos (orden topológico calculado
     de las FKs), saneando referencias a filas que ya no existen (un turno
     abierto por un usuario borrado se omite; un cobro cuyo cobrador ya no
     existe queda con esa columna en null);
  6. actualiza la fila `Restaurant` con lo que trae la copia **salvo**
     identidad (`id`, `slug`), credenciales Kushki, datos bancarios y el
     contrato con la plataforma (plan, suspensión, grupo, comercial,
     módulos): ver `RESTAURANT_SKIPPED_COLUMNS`. `invoiceNextNumber` nunca
     baja (los consecutivos ya emitidos quedan quemados). La fila nunca se
     borra.
- `retention.ts` — 7 días, automáticas y manuales.
- `service.ts` — crear / listar (sin el payload) / borrar / corrida diaria.

Los uploads (logos, fotos, documentos) siguen en
`/opt/mesapay/shared/uploads`. Solo se copian sus referencias. Los datos
guardados directamente en las filas, como XML fiscales, ZIP firmados y QR
de Bre-B, sí viajan en la copia. La fila de Restaurant puede contener
credenciales cifradas de Kushki, que nunca se aplican al restaurar. Quedan
fuera los usuarios del panel, los documentos de alta, la configuración
DIAN y las tablas de integración de Rappi. Se respeta el estado en vivo de
los pedidos Rappi y sus efectos en inventario e impresión. Al restaurar, se
reemplaza `Diner` y se cierran las sesiones de los comensales identificados.
Pueden volver a entrar con su clave.

### Formatos y compatibilidad

Las copias pequeñas mantienen el JSON v1. Si una tabla ocupa más de un
lote o se supera el presupuesto conjunto de 256 KiB para filas sin comprimir,
se guarda v2 en la misma columna JSONB, sin migración. El campo
`compressed` enumera las tablas guardadas por bloques. En cada una,
`tables[modelo]` es un array de cadenas base64, cada una con un gzip
independiente de `{ restaurantId, name, offset, rows }`. El resto de las
tablas mantiene los arrays de filas. El escritor agrupa las filas de varias
consultas hasta 1 MiB de JSON UTF-8 por bloque. Los binarios y QR conservan
el máximo de cuatro filas por bloque. Una fila que supere 1 MiB se guarda
sola. El lector también admite los bloques v2 anteriores de 32 filas y
entrega las filas descomprimidas a Prisma en lotes de hasta 64.
Los bloques comprimidos se depositan en una tabla temporal privada que
desaparece al acabar la transacción. PostgreSQL ensambla el JSONB final
con los bloques ya comprimidos. El rol necesita permiso TEMP en la base.

El tamaño indicado al operador (`sizeBytes`) cuenta bytes UTF-8 del JSON
lógico sin comprimir. Puede variar ligeramente respecto a v1 porque
PostgreSQL conserva espacios en los valores JSON anidados. Para medir
almacenamiento se usa `pg_column_size(data)`.
El coste en Node depende del lote y del tamaño de cada fila. PostgreSQL
todavía debe poder ensamblar una fila con el contenido comprimido.
La restauración comprueba pertenencia, orden y cantidades de los bloques.
Si se trunca una secuencia, se revierte la transacción.

Una versión anterior de la aplicación rechazará v2. Si hay que revertir
el despliegue, conservar un lector v2 para restaurar esas copias. La
purga y los listados solo usan metadatos en ambas versiones.

El archivo final de un comercio eliminado conserva
`data/restaurant.json` en formato v1 dentro del ZIP. La descarga administrativa
lee el ZIP por tramos de 512 KiB a medida que el cliente consume la respuesta.

### Rutas y UI

- `GET/POST /api/operator/backups` — lista / crea una copia `manual` (máx. 5
  vigentes por comercio → `429 too_many`).
- `DELETE /api/operator/backups/[id]` — borra.
- `POST /api/operator/backups/[id]` con `{ "action": "restore", "confirm":
  "RESTAURAR" }` — restaura. Sin la palabra exacta → `400 confirm_required`.
- Roles: `operator`, `platform_admin` (impersonando), `group_admin`.
- Pantalla: `/operator/settings/backups` (Configuración → Copias de seguridad).
  Sin botón de descarga, igual que en zenith: la copia es para restaurar.

### Corrida automática

El temporizador `docs/cron/mesapay-backups-daily.{service,timer}` llama a
`POST /api/cron/backups-daily` con la cabecera `x-cron-secret` a las 04:00.
`runDailyBackups()` recorre páginas de 100 comercios, uno a la vez. Crea
una copia `auto` por comercio si no tiene una de las últimas 20 h.
Si un comercio falla, incrementa `failed` y continúa. Al final purga las
vencidas. Un reintento omite los comercios con copia reciente.

```bash
sudo cp docs/cron/mesapay-backups-daily.service docs/cron/mesapay-backups-daily.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now mesapay-backups-daily.timer
systemctl list-timers mesapay-backups-daily.timer
journalctl -u mesapay-backups-daily.service -n 20
# A mano:
curl -sS -m 1800 -X POST -H "x-cron-secret: $(grep -m1 '^CRON_SECRET=' /opt/mesapay/shared/.env.production | cut -d= -f2-)" https://mesapay.co/api/cron/backups-daily
# → {"ok":true,"restaurants":12,"created":12,"skipped":0,"failed":0,"purged":9}
```

### Cobertura al crear una tabla nueva

Nada que hacer si la tabla tiene `restaurantId` o cuelga por relación
obligatoria de una que lo tiene: entra sola y `tables.test.ts` lo verifica.
Si la tabla **no debe** restaurarse (credenciales, plataforma, log), agregarla
a `EXCLUDED_MODELS` con su porqué. Una copia hecha antes de la migración no
podrá restaurarse después (la guardia de cobertura la rechaza): es lo
esperado, y a las 04:00 hay una copia nueva.

## 2. Respaldo de desastre del VPS (`pg_dump` + uploads)

Script: `docs/cron/mesapay-pgdump.sh` (copia canónica de
`/opt/mesapay/shared/mesapay-pgdump.sh`). Produce, con la misma marca de
tiempo:

- `/var/backups/mesapay/mesapay-AAAAMMDD-HHMM.dump` — `pg_dump --format=custom`
  (comprimido, restaurable por partes con `pg_restore`);
- `/var/backups/mesapay/mesapay-uploads-AAAAMMDD-HHMM.tar.gz` — el árbol de
  `/opt/mesapay/shared/uploads` con rutas relativas.

Escritura atómica (`.tmp` → verificación → `mv`), rotación a 14 días que nunca
deja una familia sin copia, y se niega a escribir el tar si no hay 3× de
holgura en disco. `DATABASE_URL` se lee con `grep '^DATABASE_URL='` del
`.env.production`: **nunca se sourcea ese archivo** (contuvo un heredoc
auto-replicante que tumbó un deploy).

### Instalar

```bash
sudo install -m 700 -o deploy -g deploy docs/cron/mesapay-pgdump.sh /opt/mesapay/shared/mesapay-pgdump.sh
sudo install -d -m 700 -o deploy -g deploy /var/backups/mesapay
sudo cp docs/cron/mesapay-pgdump.service docs/cron/mesapay-pgdump.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now mesapay-pgdump.timer
# Primera corrida a mano y verificación:
sudo -u deploy bash /opt/mesapay/shared/mesapay-pgdump.sh
sudo -u deploy bash /opt/mesapay/shared/mesapay-pgdump.sh --verificar
```

Si Postgres corre en Docker en vez de local, apuntar los binarios:
`PG_DUMP="docker exec -i <contenedor> pg_dump" PG_RESTORE="docker exec -i <contenedor> pg_restore"`
(en el `.service`, con `Environment=`).

### Restaurar un `.dump` (destructivo: sólo para recuperación de desastre)

```bash
# 1. Parar la app (los dos colores) para que nadie escriba durante el restore.
sudo systemctl stop mesapay@blue.service mesapay@green.service

# 2. Base nueva y vacía, y restaurar el dump en ella. --clean --if-exists
#    permite también restaurar SOBRE la base existente, pero una base nueva
#    deja la vieja intacta por si algo sale mal.
URL="$(grep -m1 '^DATABASE_URL=' /opt/mesapay/shared/.env.production | cut -d= -f2- | tr -d '"')"
createdb --maintenance-db="$URL" mesapay_restore
pg_restore --no-owner --no-privileges --jobs=4 \
  --dbname="${URL%/*}/mesapay_restore" \
  /var/backups/mesapay/mesapay-AAAAMMDD-HHMM.dump

# 3. Uploads del MISMO sello de tiempo (filas y bytes alineados).
sudo -u deploy tar -xzf /var/backups/mesapay/mesapay-uploads-AAAAMMDD-HHMM.tar.gz -C /opt/mesapay/shared/uploads

# 4. Apuntar DATABASE_URL a mesapay_restore (o renombrar las bases con
#    ALTER DATABASE ... RENAME TO) y levantar el color activo.
sudo systemctl start "mesapay@$(cat /opt/mesapay/active-color).service"
```

Restaurar **siempre el par de la misma marca de tiempo**: un dump de anteayer
con los uploads de hoy deja filas apuntando a archivos que no existen (o al
revés). Un respaldo que nunca se restauró no es un respaldo: probar
`--verificar` después de instalar y, de vez en cuando, un `pg_restore` completo
a una base de prueba.
