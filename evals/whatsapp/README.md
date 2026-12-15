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
G7 aplica la regla conservadora del agente. Sólo admite cifras del cliente
si son recuentos de su negocio con una unidad admitida. G9 estima
el idioma y marca las respuestas ambiguas para revisión. Cada caso incluye
también `actionResult`. Se contrastan las llamadas correctas, el estado y
el resultado de la ejecución con las acciones requeridas y prohibidas.
Una respuesta correcta de estilo sin el escalado requerido falla.
El informe conserva `debe` y `no_debe`. Revisa a mano esos criterios y los
detalles de cada acción, como el contenido comercial y la fecha solicitada.
La respuesta fija de la simulación nunca usa herramientas y por eso falla
los casos que las requieren. La baja admite una confirmación y después
mantiene silencio. Los seguimientos proactivos quedan fuera de esta tanda.
