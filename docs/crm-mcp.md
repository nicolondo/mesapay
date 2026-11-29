# OAuth del conector CRM

El recurso canónico es `https://mesapay.co/api/mcp-crm/mcp`. MESAPAY publica sus metadatos en `/.well-known/oauth-protected-resource/api/mcp-crm/mcp` y el descubrimiento del servidor de autorización en `/.well-known/oauth-authorization-server`.

El parámetro OAuth `resource` es opcional al autorizar, canjear el código y renovar el acceso. Si se omite, MESAPAY asocia el permiso a su único recurso CRM. Si se incluye, debe coincidir exactamente con la URL canónica anunciada en los metadatos.

El cliente público usa registro dinámico y PKCE S256. El código de autorización dura 5 minutos y cada token de acceso dura una hora. El cliente renueva el acceso con su refresh token. Cada renovación entrega un refresh nuevo y conserva el vencimiento original del access token anterior.

El permiso del conector no caduca por tiempo ni por inactividad. Cada llamada comprueba el rol actual y que la cuenta esté habilitada. En **Configuración → Conectores del CRM**, el administrador puede ver el último uso y revocar los permisos de ese usuario y cliente. La revocación invalida inmediatamente todos los tokens del permiso.

Durante los 90 días posteriores a la rotación, reutilizar el refresh anterior revoca todo el permiso. Pasado ese plazo, se rechaza como desconocido y el permiso sigue activo. El mantenimiento elimina los hashes rotados y los permisos revocados de más de 90 días, los códigos vencidos y los clientes huérfanos de más de 30 días. Conserva el refresh vigente aunque el cliente lleve meses sin conectarse.

## Despliegue blue/green

La vigencia se guarda en `CrmMcpGrant.authorizationExpiresAt`. Al migrar, PostgreSQL asigna NULL a todos los permisos existentes. Las nuevas autorizaciones también nacen con NULL, incluso si las crea el color anterior. La migración conserva los identificadores, las credenciales y las revocaciones.

La columna física anterior, `CrmMcpGrant.expiresAt`, permanece obligatoria para el cliente Prisma del color viejo. La migración le da a las filas existentes al menos 30 días de vigencia de compatibilidad. Las nuevas filas reciben también esa fecha por defecto. Durante el cambio y el drenaje, el color viejo puede leerlas, canjear credenciales y registrar el último uso. Ambos colores consultan la misma revocación. El color nuevo ignora la fecha antigua, también para la limpieza.

Una vuelta prolongada a la versión anterior restablece su política de 30 días y su cron de borrado por fecha. Antes de un rollback fuera de la ventana de compatibilidad, hay que volver a dar margen a la columna antigua si se quieren conservar esos permisos en aquella versión.
