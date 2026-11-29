# OAuth del conector CRM

El recurso canónico es `https://mesapay.co/api/mcp-crm/mcp`. MESAPAY publica sus metadatos en `/.well-known/oauth-protected-resource/api/mcp-crm/mcp` y el descubrimiento del servidor de autorización en `/.well-known/oauth-authorization-server`.

El parámetro OAuth `resource` es opcional al autorizar, canjear el código y renovar el acceso. Si se omite, MESAPAY asocia el permiso a su único recurso CRM. Si se incluye, debe coincidir exactamente con la URL canónica anunciada en los metadatos.

El cliente público se registra mediante DCR y usa PKCE S256. Una renovación rota el refresh token. El access token anterior conserva su vencimiento original. Reutilizar un refresh token rotado revoca la autorización completa.
