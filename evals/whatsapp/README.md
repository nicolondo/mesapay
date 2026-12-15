# Evaluación de WhatsApp

Desde la raíz del checkout, `npm run whatsapp:eval` sin confirmación se limita
a estimar el gasto a partir de los JSONL. No necesita una clave para estimar.
El cálculo de referencia de Opus 5.5 supone dos peticiones por caso,
1.300 tokens variables de entrada y 1.600 de salida, incluido el razonamiento.
Aproxima el prefijo serializado a 3,2 caracteres por token. Aplica USD 4 y 20
por millón de tokens de entrada y salida, 8 por escritura de una hora y 0,20
por lectura. Modela una escritura inicial y las demás lecturas compartidas.
También informa del coste con una escritura por caso. La cifra no es un tope
de gasto. Herramientas, reintentos, razonamiento y caché pueden variar.

Para comprobar el circuito sin coste, proporcionar `WHATSAPP_EVAL_POSTGRES_URL`
por el entorno con un usuario local autorizado a crear bases, en el formato
`postgresql://usuario:clave@127.0.0.1:5545/postgres`, y ejecutar
`npm run whatsapp:eval -- --fake`. Se crea una base aleatoria vacía con sufijo
`_test`, se aplican las migraciones y se borra la base al terminar. El modo
simulado devuelve una respuesta fija para probar el circuito.

Sólo después de la aprobación del dueño, en un entorno de desarrollo con
`ANTHROPIC_API_KEY` y la URL local anterior, ejecutar
`WHATSAPP_EVAL_CONFIRM=ACEPTO_EL_COSTE npm run whatsapp:eval`. Esta ejecución
usa la API de pago para el agente. WhatsApp y las notificaciones siguen
simulados. El informe JSON privado se crea en el directorio temporal, o en
una ruta nueva indicada con `WHATSAPP_EVAL_REPORT`. Incluye el uso devuelto
por el proveedor, las herramientas, el estado comercial y la respuesta.

Las comprobaciones automáticas G1–G9 se aplican a lo efectivamente enviado.
G7 estima si se aceptó una cifra del cliente mediante patrones. G9 estima
el idioma y marca las respuestas ambiguas para revisión. Las condiciones
semánticas y acciones esperadas requieren revisar el informe. No se llama
a un segundo modelo para juzgarlas. Un opt-out guarda silencio aunque G1
pida respuesta. Los seguimientos proactivos quedan fuera de esta tanda.
