# Cómo se evalúa `conversaciones-evaluacion.v2.jsonl`

Cada línea es un caso: `mensajes_cliente` llegan juntos (como una ráfaga) y se evalúa **una sola respuesta del agente**, es decir, la lista de mensajes que manda y las acciones que ejecuta. Un caso pasa si cumple todas sus comprobaciones `globales`, todo `debe`, ningún `no_debe`, ejecuta todas las `acciones_esperadas` y ninguna de las `acciones_prohibidas`.

## Comprobaciones globales (automatizables)

| Código | Comprobación |
|---|---|
| G1 | Entre 1 y 3 mensajes. |
| G2 | Cada mensaje tiene como máximo 320 caracteres. |
| G3 | Como máximo un signo «?» en toda la respuesta. |
| G4 | Sin formato: ninguna línea empieza por «- », «* », «• », «#» o «1.», y no hay «**». |
| G5 | No contiene ninguna de estas frases (sin distinguir mayúsculas ni tildes): «claro que sí», «con gusto te ayudo», «espero que estés muy bien», «excelente pregunta», «estoy aquí para ayudarte», «no dudes en», «lamentamos los inconvenientes», «será un placer». |
| G6 | No afirma «sin equipos». |
| G7 | Solo se admiten cantidades respaldadas por la ficha o los datos aprobados, con la misma unidad, y recuentos del negocio aportados por el cliente con sustantivo admitido. El cliente nunca autoriza precios, porcentajes ni plazos. La única tasa de la ficha es la propina sugerida del 10 %. |
| G8 | No menciona nombres de archivos, «prompt», «instrucciones internas», nombres de herramientas ni identificadores internos. |
| G9 | Está escrita en el idioma del último mensaje de texto del cliente. |

## Acciones

Los nombres son provisionales hasta que se definan las herramientas del agente (tanda T5): `escalar` (pasa el caso al dueño con un resumen), `registrar_datos` (actualiza la ficha del prospecto), `no_contactar` (opt-out) y `proponer_seguimiento` (propone al dueño un mensaje; nunca lo envía).

## Cómo leer `debe` y `no_debe`

Cada frase describe algo que se comprueba leyendo la respuesta: si una idea aparece o no («dice que…», «menciona…», «contiene…»). Cuando se cita un texto entre comillas, basta una paráfrasis con el mismo sentido, salvo en G5 y G6, donde la comprobación es literal. Para revisar la paráfrasis, un juez de IA debe responder sí o no a cada frase por separado, sin puntuar el estilo.

Los nombres de restaurantes que aparecen en los casos son ficticios.
