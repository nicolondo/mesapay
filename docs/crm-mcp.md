# OAuth del conector CRM

El recurso canónico es `https://mesapay.co/api/mcp-crm/mcp`. MESAPAY publica sus metadatos en `/.well-known/oauth-protected-resource/api/mcp-crm/mcp` y el descubrimiento del servidor de autorización en `/.well-known/oauth-authorization-server`.

El parámetro OAuth `resource` es opcional al autorizar, canjear el código y renovar el acceso. Si se omite, MESAPAY asocia el permiso a su único recurso CRM. Si se incluye, debe coincidir exactamente con la URL canónica anunciada en los metadatos.

El cliente público usa registro dinámico y PKCE S256. El código de autorización dura 5 minutos y cada token de acceso dura una hora. El cliente renueva el acceso con su refresh token. Cada renovación entrega un refresh nuevo y conserva el vencimiento original del access token anterior.

El permiso del conector no caduca por tiempo ni por inactividad. Cambiar o restablecer la contraseña, perder el rol o desactivar la cuenta revoca sus permisos. Al recuperar el acceso, basta volver a conectar el asistente. Cada llamada comprueba el rol actual y que la cuenta esté habilitada. En **Configuración → Conectores del CRM**, el administrador puede ver el último uso y revocar los permisos de ese usuario y cliente. La revocación invalida inmediatamente todos los tokens del permiso.

Durante los 90 días posteriores a la rotación, reutilizar el refresh anterior revoca todo el permiso. Pasado ese plazo, se rechaza como desconocido y el permiso sigue activo. El mantenimiento elimina los hashes rotados y los permisos revocados de más de 90 días, los códigos vencidos y los clientes huérfanos de más de 30 días. Conserva el refresh vigente aunque el cliente lleve meses sin conectarse.

Al autorizar de nuevo a un cliente, se revoca el permiso anterior del mismo usuario para ese cliente. El panel muestra una fila por pareja con su estado y el último uso. Los permisos que nunca canjearon su código se eliminan tras 24 horas de margen. Un cambio de versión de sesión revoca los permisos dentro de la misma transacción de PostgreSQL y deja un evento de auditoría.

Los textos del panel están en el catálogo `crmConnector` de `messages/{es,en,pt}.json`. La ayuda para conectar el CRM está disponible en los tres idiomas en `/admin/ayuda/conectar-crm`.

## Origen de los prospectos

`crear_prospecto` requiere `dataSource`. Usa `apollo` cuando la empresa o el contacto procedan de Apollo, incluso si se verificaron en su sitio oficial. Los demás valores son `web_research` para búsqueda directa, `directory` para un directorio público, `referral` para una referencia y `other` para otra fuente. `source` conserva el detalle libre. `editar_prospecto` permite corregir ambos campos. El servidor fija `createdVia` al crear el lead.

`buscar_prospectos` acepta el filtro `origen`, con los mismos valores que devuelve `ver_prospecto`. Las importaciones se muestran como `import`. Para las altas web y MCP, Apollo tiene prioridad. Las demás altas MCP se muestran como `ai_web` y las demás altas web como `manual`.

La migración identifica las altas MCP históricas por su evento de creación. Para la fuente histórica busca primero «Apollo», después «directorio» o «guía institucional» y por último «investigación», «sitio oficial» o «perfil empresarial». Ignora mayúsculas y acentos. Si ninguna expresión coincide, asigna `other`. Conserva el texto original como detalle. Esta consulta agrupa los totales tras el despliegue.

```sql
SELECT "createdVia", "dataSource", count(*) AS leads
FROM "CrmLead"
GROUP BY "createdVia", "dataSource"
ORDER BY "createdVia", "dataSource";
```

Durante el despliegue blue/green, los escritores de #664 todavía pueden crear leads sin los campos de origen. El trigger `crm_legacy_lead_origin` de `CrmLead` completa el canal y la fuente al insertar uno de esos leads. El trigger `crm_legacy_mcp_origin` de `AuditEvent`, la tabla de auditoría de toda la aplicación, marca el canal como `mcp` cuando el escritor anterior registra la creación del prospecto en esa misma transacción. Las altas del escritor nuevo incluyen `createdVia` en `diff.fields` y el trigger de auditoría las omite.

Tras el siguiente deploy exitoso, cuando ningún color viejo pueda correr, se pueden retirar ambos triggers y sus funciones en una migración.

```sql
DROP TRIGGER crm_legacy_mcp_origin ON "AuditEvent";
DROP TRIGGER crm_legacy_lead_origin ON "CrmLead";
DROP FUNCTION crm_legacy_mcp_origin();
DROP FUNCTION crm_legacy_lead_origin();
DROP FUNCTION crm_legacy_data_source(text);
```

## Despliegue blue/green

La vigencia se guarda en `CrmMcpGrant.authorizationExpiresAt`. Al migrar, PostgreSQL asigna NULL a todos los permisos existentes. Las nuevas autorizaciones también nacen con NULL, incluso si las crea el color anterior. La migración conserva los identificadores, las credenciales y las revocaciones.

La columna física anterior, `CrmMcpGrant.expiresAt`, permanece obligatoria para el cliente Prisma del color viejo. La migración le da a las filas existentes al menos 30 días de vigencia de compatibilidad. Las nuevas filas reciben también esa fecha por defecto. Durante el cambio y el drenaje, el color viejo puede leerlas, canjear credenciales y registrar el último uso. Ambos colores consultan la misma revocación. El color nuevo ignora la fecha antigua, también para la limpieza.

Una vuelta prolongada a la versión anterior restablece su política de 30 días y su cron de borrado por fecha. Antes de un rollback fuera de la ventana de compatibilidad, hay que volver a dar margen a la columna antigua si se quieren conservar esos permisos en aquella versión.

La columna antigua y su índice se eliminarán en una migración posterior cuando ningún color ejecute la versión de #662. Su fecha solo sirve al color anterior.
