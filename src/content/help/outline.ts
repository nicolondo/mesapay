/**
 * Índice de TODOS los artículos planeados del centro de ayuda.
 *
 * Es el contrato entre el mapa de cobertura (`coverage.ts`: qué pantalla
 * explica cada artículo) y el contenido (`<idioma>/<categoria>.json`). Los
 * tests exigen que una categoría con artículos tenga exactamente estos slugs,
 * ni uno más ni uno menos, en los tres idiomas.
 *
 * Se armó leyendo el código de cada pantalla (etiquetas de `messages/es.json`
 * y reglas de los componentes y de `src/lib`), no de memoria. `covers` dice
 * qué tiene que explicar el artículo; los nombres entre comillas son los
 * textos exactos de la interfaz en español.
 *
 * `legacy` guarda el texto de la guía rápida que tenía la ayuda anterior
 * (`opErp.helpGuide*`), como punto de partida para quien escriba el artículo.
 *
 * Etapa 2: cada redactor edita SOLO el bloque de su categoría (están
 * separados para que git combine sin conflictos). Ver README.md.
 */
import type { HelpCategoryId } from "./categories";

export type HelpOutlineEntry = {
  /** En español, kebab-case, único en toda la ayuda. */
  slug: string;
  /** Título de trabajo en español (el definitivo va en el JSON). */
  title: string;
  /** Qué tiene que cubrir, en una línea. */
  covers: string;
  /** Texto de la guía rápida anterior, si había una para este tema. */
  legacy?: string;
};

export const HELP_OUTLINE: Record<HelpCategoryId, HelpOutlineEntry[]> = {
  /* ─────────────────────────── primeros-pasos ─────────────────────────── */
  "primeros-pasos": [
    { slug: "conectar-crm", title: "Conectar un asistente al CRM", covers: "Autorizar el acceso, gestionar prospectos y revocar el conector." },
    { slug: "whatsapp-de-la-plataforma", title: "Conectar WhatsApp y asignar el agente", covers: "Vincular por QR, riesgo de bloqueo, lista de chats, asignación masiva por modo, hilo, exclusión, «no contactar», propuestas, ajustes y desvincular." },
    {
      slug: "por-donde-empezar",
      title: "Por dónde empezar con MESAPAY",
      covers:
        "Qué deja creado el registro (cuenta de operador, el restaurante y una mesa o el mostrador; la carta empieza vacía), el correo de bienvenida para crear la contraseña y el orden recomendado: Identidad, Impuestos, Usuarios, Mesas y QR, Carta, Estaciones, Impresoras y Pagos, todo desde Configuración.",
    },
    {
      slug: "conocer-el-panel",
      title: "Conoce el panel del restaurante",
      covers:
        "Resumen (\"Ventas netas hoy\" y lo que falta por cobrar de las mesas abiertas, \"Órdenes pagadas\", \"Ticket promedio\", \"Abiertas ahora\", caja, ventas de 7 días, top platos, mesas activas), el menú lateral y sus grupos, la barra de arriba (\"Buscar orden\", \"Cierre de turno\", \"Nueva orden\"), \"Ir a una sección\" (⌘ K) y por qué algunos ítems no aparecen (módulos).",
    },
    {
      slug: "identidad-del-comercio",
      title: "Completa la identidad del comercio",
      covers:
        "Logo, nombre del restaurante, razón social, NIT con dígito de verificación, dirección, ciudad con código DANE y teléfono; dónde aparece cada dato; errores del dígito de verificación; razón social compartida en grupos.",
    },
    {
      slug: "usuarios-y-roles",
      title: "Crea los usuarios de tu equipo",
      covers:
        "Roles Operador (dueño), Mesero, Cocina, Bar y Datáfono, a qué pantalla entra cada uno, crear, editar, cambiar la contraseña y eliminar; correo único; no puedes eliminarte ni cambiar tu propio rol.",
    },
    {
      slug: "mesas-por-mesero",
      title: "Asigna mesas a cada mesero",
      covers:
        "\"Mesas por mesero\": secciones con \"Todas\", \"Ninguna\" y \"Rango\", qué ve el mesero según su sección (sin mesas marcadas ve todas), guardado automático y el campo \"Comisión (%)\".",
    },
    {
      slug: "permisos-propinas-y-turnos",
      title: "Define permisos, propinas y turnos del equipo",
      covers:
        "\"Políticas operativas\": reparto de propinas, turno único o por mesero, mesero sin turno del local, \"Solo el administrador y el datáfono pueden iniciar el cobro\", quién puede no cobrar, gastos de representación, quién mueve platos entre mesas, riesgo de irse sin pagar y la hora de inicio del día contable.",
    },
    {
      slug: "suscripcion",
      title: "Tu suscripción y el débito automático",
      covers:
        "Plan activo y su precio, estados, próximo cobro o vencimiento, \"Activar débito automático\", \"Cambiar tarjeta\", \"Cancelar débito automático\", historial de pagos y qué pasa si la cuenta queda suspendida.",
    },
    {
      slug: "cambiar-el-idioma",
      title: "Cambia el idioma de la plataforma",
      covers:
        "Selector de idioma (Español, English, Português) en el panel y en la pantalla de ingreso, que la elección queda en cada dispositivo, que la moneda no cambia y que la carta del comensal se traduce aparte.",
    },
  ],

  /* ─────────────────────────── salon-y-pedidos ─────────────────────────── */
  "salon-y-pedidos": [
    {
      slug: "pedidos-de-rappi",
      title: "Recibe pedidos de Rappi y relaciona los platos",
      covers: "Alertas, aceptación y rechazo, revisión, vencimiento, cancelación, historial y equivalencias de productos y adicionales.",
    },
    {
      slug: "tomar-un-pedido-desde-mesas",
      title: "Toma y marcha un pedido desde Mesas",
      covers:
        "Tocar una mesa libre (o \"+ Agregar platos\") abre la carta en \"Modo mesero\"; modificadores, \"+ Nota para la cocina\", \"Ver y enviar pedido\", \"Marchar orden\" / \"Marchar adición\" y \"¿Cómo quieres que salga?\" (\"Lo que vaya saliendo\" / \"Fuertes juntos\", solo en el primer envío); al enviar vuelve a Salón; en mostrador el botón es \"Ir a pagar\" y la cocina recibe después del pago (se cobra desde la ficha de Mostrador).",
      legacy:
        "Los comensales piden por QR o el mesero desde su app. Cada pedido entra a Cocina y Bar por estación, con su tiquete.",
    },
    {
      slug: "la-pantalla-mesas",
      title: "Lee la pantalla Mesas y la ficha de cada mesa",
      covers:
        "Colores por riesgo de irse sin pagar, filtros \"Todas\", \"Por cobrar\", \"Recién pagadas\" y \"Libres\", la ficha \"Estado del pedido\" (pendiente, comensal identificado, \"Agregar platos\", \"Agregar cargo o servicio\") y \"🔥 Apurar\"; modo mostrador.",
    },
    {
      slug: "crear-mesas-e-imprimir-qr",
      title: "Crea mesas e imprime sus códigos QR",
      covers:
        "\"Editar mesas\", \"+ Añadir mesa\" (\"Una\" / \"Varias\", hasta 200), número y nombre, por qué no se borra una mesa con historial, \"Imprimir QRs\" (hoja A4), \"Links para compartir\" y el QR de recogida.",
    },
    {
      slug: "tablero-de-cocina-y-bar",
      title: "Trabaja con el tablero de Cocina y Bar",
      covers:
        "Columnas \"Por preparar\", \"En cocina\" / \"En preparación\" y \"Listo\"; \"Empezar\", \"Listo\", \"Servir\", las acciones por tarjeta y \"Servir todo\" (solo administrador); código corto, \"Montó: …\", \"Recoger\", \"Fuertes juntos\", platos apurados; cuenta regresiva y pestañas de sub-estación del bar; pitido de pedidos nuevos (\"Probar sonido\"); cancelar desde cocina.",
    },
    {
      slug: "estaciones-de-preparacion",
      title: "Decide a qué estación va cada plato",
      covers:
        "\"Estaciones de preparación\": \"¿Tenés bartender?\", sub-estaciones del bar, estación por categoría (Cocina, Bar / barista, Refri / mostrador), cambiar toda una carta de estación y \"Marchar automáticamente al llegar el pedido\".",
    },
    {
      slug: "salon-entregar-platos-y-llamadas",
      title: "Usa Salón para entregar platos y atender llamadas",
      covers:
        "Secciones de Salón: cancelaciones (cuando queda cancelada toda una ronda; \"Avisé al cliente\"), \"Llamadas pendientes\" (\"Voy en camino\"), pedidos de datáfono y de efectivo, platos listos por mesa (\"Marcar todo\", \"Entregar\"), \"Aún en preparación\" y \"Fuertes juntos\".",
    },
    {
      slug: "corregir-un-pedido",
      title: "Cancela, no cobres o mueve un plato",
      covers:
        "\"Cancelar\" (plato no entregado) vs \"No cobrar\" (entregado) y sus motivos, la regla de que tras empezar la preparación solo el administrador cancela, \"Cancelar la cuenta\", \"Mover\" un plato y \"Mover a otra mesa\" la cuenta, y los permisos y errores de cada acción.",
    },
    {
      slug: "buscar-y-revisar-ordenes",
      title: "Busca una orden y revisa su detalle",
      covers:
        "\"Órdenes\": navegador de periodo (Día, Semana, Mes, Rango; flechas, \"Volver a hoy\", días de negocio con la hora de corte), totales del periodo (Órdenes, Pagadas, Ventas brutas), filtro de estado con cantidades, lista paginada de 50, búsqueda por código (en el periodo, o \"Buscar en todas las fechas\") y por número de factura o nota crédito (siempre en todas las fechas), \"Buscar orden o factura\" de la barra de arriba, la factura en la fila (número, estado DIAN y menú ⋯), y el detalle: cifras, acciones, factura, rondas y sus estados, \"Por persona\" y pagos. Quién montó cada ronda no está en el detalle: se ve en la ficha de la mesa y en el tablero.",
    },
    {
      slug: "reservas",
      title: "Recibe y gestiona reservas",
      covers:
        "Configuración de Reservas (link, Google Maps, \"Confirmar solas\", duración, anticipación, turnos, depósito), mesas reservables con capacidad, consumo mínimo y depósito, el \"Mapa del salón\" y el tablero Reservas (\"Confirmar\", \"Llegaron\", \"No-show\", aplicar el abono a la cuenta).",
    },
    {
      slug: "etiquetas-de-platos",
      title: "Crea las etiquetas de tus platos",
      covers:
        "\"Etiquetas de platos\": las cinco por defecto, emoji, nombre visible e ID, ordenar, máximo 20, cómo se asignan en el editor del plato, que cambiar el ID les quita la etiqueta a los platos que la tenían y dónde se ven (la carta del comensal y la del Modo mesero; no en cocina ni en comandas).",
    },
  ],

  /* ─────────────────────────── cobro-y-caja ─────────────────────────── */
  "cobro-y-caja": [
    {
      slug: "cobrar-una-cuenta",
      title: "Cobra una cuenta paso a paso",
      covers:
        "\"Cobrar la cuenta\" desde la ficha de la mesa o desde \"Acciones\" de la orden, \"Confirma tu pedido\", la propina (\"Sin propina\", 5 a 20 %, 10 % por defecto), el botón de cada medio, la factura y \"Cobro realizado\"; con \"Solo el administrador y el datáfono pueden iniciar el cobro\": \"Pedir la cuenta\", \"El cobro lo hace el administrador\" y el aviso a pantalla completa (\"El mesero avisa\" / \"Pidieron la cuenta\").",
      legacy:
        "Desde Salón o la app del mesero: efectivo, datáfono o cortesía (gastos de representación). Tras el pago se ofrece la factura al cliente.",
    },
    {
      slug: "cobrar-en-efectivo",
      title: "Cobra en efectivo y entrega la devuelta",
      covers:
        "\"Recibir en efectivo\" en el cobro (\"¿Con qué te pagó?\", \"Cuenta exacta\", \"Devuelta dada\", \"Le devuelvo\" / \"Lo deja de propina\") y \"Registrar cobro\" en Salón para el efectivo que pidió el comensal (\"Pagó exacto\", \"Que se quede con el cambio\"); a qué caja entra según el tipo de turno y el aviso cuando el mesero no tiene turno abierto.",
    },
    {
      slug: "cobrar-con-datafono",
      title: "Cobra con datáfono",
      covers:
        "Datáfono Kushki (\"Cobrar con datáfono\", directo al datáfono, eligiendo \"¿A qué datáfono?\" si hay varios, o desde Salón en \"Pidió datáfono\") vs datáfono propio del comercio (\"Cobrar con datáfono del comercio\", \"Aprobado\" / \"Rechazado\"), errores de envío, cobros sin respuesta y la pantalla \"Mesas en vivo\" del usuario Datáfono (su orden, \"Toca para cobrar\" y \"Cobrar\" para empezar el cobro, y lo que no puede hacer).",
    },
    {
      slug: "dividir-la-cuenta",
      title: "Divide la cuenta o combina medios de pago",
      covers:
        "\"¿Cómo cobrar?\": \"Todo\", \"Partes iguales\" (2 a 20, sobre lo que falta), \"Individual\" (por nombre en los platos) y \"Combinar medios\" (efectivo + datáfono: \"Propina para toda la cuenta\", \"Importe de este pago\", \"Cobrar saldo restante\", \"No se recibió este pago\"); en mostrador solo \"Todo\" y \"Combinar medios\".",
    },
    {
      slug: "pagos-pendientes-del-comensal",
      title: "Confirma los pagos que pidió el comensal",
      covers:
        "\"El comensal pidió pagar con…\" en Salón, la ficha y el cobro; \"Confirmar pago recibido\"; que cobrar de otra forma reemplaza las solicitudes de efectivo y de datáfono del comercio; \"No se recibió este pago\" (en \"Combinar medios\") y \"Pago en línea en curso\", que no se reemplaza.",
    },
    {
      slug: "imprimir-la-precuenta",
      title: "Imprime la precuenta",
      covers:
        "\"Imprimir precuenta\" y \"Ver precuenta\" desde la ficha de la mesa, la propina sugerida (siempre 10 % sobre el valor antes de impuestos), que no es factura ni numera nada, y la impresión por la impresora de facturas del agente o por el navegador.",
    },
    {
      slug: "factura-antes-de-cobrar",
      title: "Imprime la factura antes de cobrar",
      covers:
        "\"Imprimir factura\" desde la ficha de la mesa (panel y app del mesero) y desde el cobro, sin método de pago: cliente de la factura (consumidor final por defecto, a nombre del cliente o cliente registrado, correo), \"Emitir e imprimir factura\", la DIAN (medio de pago «Instrumento no definido», sale al aceptarse, precuenta mientras), el papel (\"Pendiente de pago\", propina sugerida y TOTAL CON PROPINA), cobrarla con cualquier medio sin otra factura, la cuenta cerrada (\"Facturada · pendiente de pago\", sin agregar ni quitar platos, nota crédito para corregir, cuenta nueva para lo adicional) y el cliente que se fue sin pagar (Cierre, anulación, cortesía).",
    },
    {
      slug: "cobrar-a-credito",
      title: "Vende a crédito y registra abonos",
      covers:
        "Cliente con \"Permitir pagar a crédito\", límite (el único freno) y plazo (solo fecha de vencimiento), \"Cobrar a crédito\" al cobrar (todo lo pendiente; no está en \"Combinar medios\"), que no entra en caja, \"Abonar\" (\"Cuenta donde entró la plata\"), \"Estado de cuenta\" y \"Reversar abono\".",
    },
    {
      slug: "descuentos-para-clientes",
      title: "Da descuentos a tus clientes",
      covers:
        "Descuento del comensal registrado (1 a 100 %; se aplica al pedir con su cuenta, con \"Soy … · aplicar mi cuenta\" o con \"Identificar\" en la ficha de la mesa; \"Quitar descuento\"; solo antes de cualquier pago) vs descuento comercial del cliente de facturación (0,01 a 50 %), y el historial de la ficha del comensal.",
    },
    {
      slug: "cortesias-y-productos-no-cobrados",
      title: "Cortesías, gastos de representación y productos no cobrados",
      covers:
        "Quién puede no cobrar (roles marcados y la regla de preparación empezada), cerrar una cuenta como cortesía desde el cobro (\"¿A quién se le dio?\", solo sin pagos), \"No cobrar\" un plato entregado con su motivo, y los informes \"Gastos de representación\" / \"Productos no cobrados\": filtros, tipos, vistas y \"Descargar CSV\".",
    },
    {
      slug: "cobros-reembolsos-y-conciliacion",
      title: "Revisa cobros, devuelve un pago o concilia",
      covers:
        "Lista de Cobros (búsqueda por código, estados, \"Requiere revisión\", detalle de la tarjeta) y, en el detalle de la orden, \"Devolver\" (solo tarjeta, Apple Pay o datáfono Kushki; parcial o total; solo administradores) y \"Conciliar pago\".",
    },
    {
      slug: "abrir-y-cerrar-el-turno",
      title: "Abre y cierra el turno del día",
      covers:
        "Cierre del día: \"Abrir turno\" con efectivo inicial, cuentas abiertas que bloquean el cierre, \"Cerrar turno\" con conteo y diferencia, \"Cerrar también los turnos de meseros\", el día contable (corte a las 5:00 por defecto) y la jornada de cada cierre, \"Cierres recientes\" y el detalle imprimible de cada turno con el impuesto al consumo (INC).",
      legacy:
        "En Cierre cuadrás la caja del turno: ventas por método de pago, propinas y diferencias del arqueo.",
    },
    {
      slug: "la-caja",
      title: "Lleva la caja: base, ingresos y egresos",
      covers:
        "Tarjeta \"Caja\" en Resumen y Cierre: cómo se calcula \"En caja\", \"Registrar egreso\" (egreso o ingreso), editar la base, \"Cajas de meseros\" y \"Consolidado\".",
    },
    {
      slug: "pos-de-mostrador",
      title: "Enciende el POS de mostrador",
      covers:
        "Configuración → Caja: \"Usar el POS de caja\", \"Sugerir propina al cobrar\", \"Tiquete impreso\" (Automático/Siempre/Nunca), para qué tipo de comercio sirve, el nombre del cliente en cocina/barra/entrega y qué pasa si no se escribe.",
    },
  ],

  /* ─────────────────────────── app-del-mesero ─────────────────────────── */
  "app-del-mesero": [
    {
      slug: "entrar-e-instalar-la-app",
      title: "Entra a la app del mesero e instálala en el celular",
      covers:
        "Ingreso con el correo y la contraseña que crea el dueño (y \"¿Olvidaste tu contraseña?\"), instalar \"MP MESERO\" con \"Agregar a pantalla de inicio\", activar los avisos (\"Activar\") y qué avisos llegan, cómo salir.",
    },
    {
      slug: "mis-mesas",
      title: "Toma y suelta tus mesas",
      covers:
        "\"Mis mesas\" en Yo: tomar o soltar una mesa, las mesas sin mesero, que la mesa de otro mesero solo se toma si está libre (ocupada queda bloqueada) y que sin mesas propias se ven todas.",
    },
    {
      slug: "mesas-y-ficha-en-la-app",
      title: "Usa Mesas y la ficha de la mesa en la app",
      covers:
        "Pestaña Mesas: filtros, colores y campana; la ficha \"Estado del pedido\": identificar al comensal, agregar platos o cargos, precuenta, apurar, cancelar o no cobrar según permisos.",
    },
    {
      slug: "pedir-desde-la-app",
      title: "Toma un pedido desde la app",
      covers:
        "\"Tomando pedido en Mesa N\": buscar en la carta, modificadores, notas, \"Marchar orden\" / \"Marchar adición\" y a dónde vuelve al enviar.",
    },
    {
      slug: "salon-en-la-app",
      title: "Atiende el Salón desde la app",
      covers:
        "Entregar platos listos, \"Voy en camino\", \"Avisé al cliente\", cobros de datáfono propio (\"Aprobado\" / \"Rechazado\") y de efectivo (\"Registrar cobro\").",
    },
    {
      slug: "cobrar-desde-la-app",
      title: "Cobra una cuenta desde la app",
      covers:
        "\"¿Cómo cobrar?\" (Todo, Partes iguales, Individual, Combinar medios), propina, cliente, factura, efectivo, datáfono Kushki (\"¿A qué datáfono?\") o del comercio, crédito, gastos de representación, \"Cobro realizado\" / \"Pago recibido\" y la factura al final.",
    },
    {
      slug: "turno-del-mesero",
      title: "Abre y cierra tu turno de mesero",
      covers:
        "Tarjeta del turno en Yo según la política del local, \"Abrir turno\" con base, \"Cerrar turno\" con \"Arqueo de tu caja\", cifras del día y \"Mis comisiones\".",
    },
    {
      slug: "por-que-no-puedo-cobrar-o-mover",
      title: "Por qué no veo Cobrar, Mover o No cobrar",
      covers:
        "Cobro reservado al administrador, sin turno abierto, mover solo para administradores, roles que pueden no cobrar, preparación ya empezada y mesas fuera de la sección.",
    },
  ],

  /* ─────────────────────── experiencia-del-comensal ─────────────────────── */
  "experiencia-del-comensal": [
    {
      slug: "el-qr-de-la-mesa",
      title: "Qué pasa cuando el comensal escanea el QR",
      covers:
        "El QR abre la carta de esa mesa (permiso de 12 horas en ese celular), \"¿Cómo te llamamos?\", \"Solo ver la carta\", la página de bienvenida del restaurante, por qué el enlace de un pedido no abre en otro celular y cómo ayuda el equipo.",
    },
    {
      slug: "la-carta-del-comensal",
      title: "Cómo ve tu carta el comensal",
      covers:
        "Pestañas de cartas, \"Categorías\", búsqueda en toda la carta, vistas \"Lista\" / \"Cuadrícula\" / \"Editorial\", etiquetas, estrellas, platos agotados (no se muestran) e idioma con traducción automática.",
    },
    {
      slug: "como-pide-el-comensal",
      title: "Cómo pide el comensal y sigue su pedido",
      covers:
        "\"¿Cómo te llamamos?\", carrito y su aviso \"¡Agregado!\", \"Marchar orden\" / \"Marchar adición\", \"¿Cómo quieres que salga?\", estado en vivo y tiempo estimado, cancelar un plato \"Por preparar\", \"Llamar al mesero\", \"Añadir más\"; en mostrador paga primero.",
    },
    {
      slug: "como-paga-el-comensal",
      title: "Cómo paga el comensal",
      covers:
        "\"¿Cómo quieres pagar?\" (\"Todo\", \"Partes iguales\", \"Lo mío\"), propina, bono, medios disponibles (Apple Pay, tarjeta, PSE, datáfono, efectivo), pantallas de espera, verificación del banco, pago rechazado, \"Pagar más\" y qué ve el comensal cuando el equipo cobra de otra forma.",
    },
    {
      slug: "factura-del-comensal",
      title: "Factura genérica o personalizada para el comensal",
      covers:
        "\"Factura electrónica genérica\" (correo opcional) y \"Factura electrónica personalizada\" (correo obligatorio, NIT sin dígito de verificación), pedirla antes o después de pagar, datos guardados en el celular, \"Corregir datos\" y qué cambia con la facturación electrónica activa.",
    },
    {
      slug: "cuenta-del-comensal",
      title: "La cuenta del comensal en tu restaurante",
      covers:
        "\"Crea tu cuenta\" (desde \"¿Tienes cuenta MESAPAY?…\" en la carta), entrar con \"Cédula o correo\" o con enlace por correo (vence en 20 minutos), \"Mi cuenta\" (órdenes, perfil, seguridad) y cómo se aplica su descuento.",
    },
    {
      slug: "resenas-de-platos",
      title: "Reseñas de tus platos",
      covers:
        "El comensal califica de 1 a 5 estrellas los platos servidos (\"¿Qué te pareció?\"), y la pantalla Reseñas: promedios, \"Por plato\" y \"Comentarios recientes\" (últimas 200).",
    },
    {
      slug: "reservas-del-comensal",
      title: "Cómo reserva el comensal",
      covers:
        "\"Reservá tu mesa\": fecha, personas (1 a 8), horario, mesa en el mapa, depósito (mesa apartada 15 minutos, sin devolución automática), código, \"Ver o cancelar mi reserva\" y \"Cancelar mi reserva\" (hasta la hora de la reserva).",
    },
    {
      slug: "pedidos-para-llevar",
      title: "Pedidos para recoger",
      covers:
        "QR de recogida (lo activa MESAPAY), horario y espera máxima, \"Tu nombre\" y \"Celular\", pago con Apple Pay antes de cocina, seguimiento \"Pedido para recoger\" y \"Muestra el código al cajero\", y cómo lo atiende el equipo.",
    },
  ],

  /* ─────────────────────────── carta-y-produccion ─────────────────────────── */
  "carta-y-produccion": [
    {
      slug: "crear-la-carta",
      title: "Crea tu carta: categorías y productos",
      covers:
        "\"+ Nueva categoría\", \"+ Producto\" y la hoja \"Editar producto\": nombre, precio, \"Prep (min)\", descripción (\"Generar descripción con IA\"), foto, \"Llevar inventario\", estación, etiquetas; categoría de platos fuertes; límites y errores.",
    },
    {
      slug: "organizar-la-carta",
      title: "Ordena la carta, sepárala en cartas y edita en bloque",
      covers:
        "\"Orden de los platos\" (\"Alfabético\" / \"Manual\"), flechas y arrastre, \"Subcat. de\", búsqueda, acciones masivas (mover, estación, IA, copiar modificadores, eliminar) y \"Cartas\" (\"+ Nuevo menú\", ordenar, eliminar, mover categorías).",
    },
    {
      slug: "modificadores",
      title: "Agrega modificadores y adiciones",
      covers:
        "Grupos con \"Uno solo\" / \"Varias\", \"Obligatorio\", opción por defecto, precio adicional y descripción, máximo 8 grupos y 12 opciones, copiar modificadores y \"Convertir en modificador\".",
    },
    {
      slug: "agotar-archivar-o-eliminar-un-plato",
      title: "Agota, archiva o elimina un plato",
      covers:
        "\"Disponible\" / \"Agotado\", \"Archivar\", que eliminar un plato con pedidos lo archiva, que una categoría con platos no se borra y que cocina puede sacar un plato de la carta al cancelarlo.",
    },
    {
      slug: "importar-la-carta",
      title: "Importa tu carta desde un PDF, una foto o un enlace",
      covers:
        "\"Importar carta con AI\": archivos aceptados y límites, enlaces de Shopify, Justo, Cluvi y Menüpp, revisión (\"Revisar (confianza …)\", categorías nuevas), \"Importar a\" y que reimportar duplica.",
    },
    {
      slug: "traducir-la-carta",
      title: "Traduce tu carta a inglés y portugués",
      covers:
        "\"Traducir carta con IA\", edición manual por celda (se guarda al salir de la celda), \"Volver a traducir todo con IA\" (conserva lo editado), que la carta del comensal solo muestra lo ya traducido (lo nuevo o cambiado queda en español hasta volver a traducir) y que los modificadores no se traducen.",
    },
    {
      slug: "insumos-y-proveedores",
      title: "Crea tus insumos y proveedores",
      covers:
        "Insumos (dimensión, \"Llevar inventario\", precio de referencia, punto de reorden, código de barras principal —los demás se agregan en Inventario—, archivar, acciones masivas, \"Importar con IA\" solo con Inventario) y proveedores (datos, condiciones de pago, \"Lista de precios\", un solo preferido por insumo, \"IVA de compras descontable\").",
    },
    {
      slug: "archivar-o-eliminar-un-insumo",
      title: "Archiva o elimina un insumo",
      covers:
        "Diferencia entre \"Archivar\" y \"Eliminar\"; cuándo se puede eliminar (sin existencias, movimientos, órdenes de compra, conteos, recetas, sub-receta ni historial de precios) y qué se va con el insumo (códigos de barras, presentaciones de proveedor, nombres de factura recordados); \"Eliminar\" en la fila y en la ficha de Insumos y en el menú ⋯ de Inventario; filtro \"Sin movimientos\" y eliminación en bloque (\"Sí, eliminar\"); \"Restaurar\"; los avisos \"No se puede eliminar: …\" y qué hacer con cada motivo.",
    },
    {
      slug: "recetas-y-food-cost",
      title: "Arma las recetas y controla el food cost",
      covers:
        "Pestaña \"Platos\": líneas, merma, \"Food cost\" y su semáforo, \"Insumos por modificador\", \"Insumos al alza\", e \"Ingeniería\" (\"Estrellas\", \"Caballitos de batalla\", \"Incógnitas\", \"Perros\").",
      legacy:
        "Cargás los insumos, armás las recetas y el sistema descuenta el inventario al vender para calcular el costo real (CMV).",
    },
    {
      slug: "sub-recetas-y-produccion",
      title: "Crea sub-recetas y registra la producción por lotes",
      covers:
        "\"Nueva sub-receta\" (insumo elaborado y rendimiento), \"Producir\" / \"Registrar producción\", consumo estimado, costo parcial y que no se anula un lote.",
    },
    {
      slug: "inventario-del-dia-a-dia",
      title: "Registra entradas, ajustes y mermas de inventario",
      covers:
        "\"Existencias\" (resumen \"Valor del inventario\" sobre lo filtrado, filtros \"Bajo mínimo\", \"Con existencias\", \"Archivados\" con su conteo, columnas y páginas de 50), menú ⋯ de cada insumo (\"Registrar entrada\", \"Hacer un ajuste\", \"Registrar merma\", \"Ver movimientos\", \"Códigos de barras\", \"Editar insumo\", \"Archivar\"/\"Restaurar\" y \"Eliminar\" en los que nunca tuvieron movimientos): \"Entrada\", \"Ajuste\", \"Merma\" y motivos, costo promedio, \"Categorías sin inventario\"; \"Movimientos\" (filtro por insumo, \"Cargar más\") y el consumo por venta (requiere Inventario y Recetas, y \"Llevar inventario\" en el plato y en el insumo).",
    },
    {
      slug: "conteo-de-inventario",
      title: "Haz un conteo físico con lector de código de barras",
      covers:
        "\"Nuevo conteo\" (\"Qué contar\"), etapas \"Conteo inicial\", \"Preliminar\", \"Conteo definitivo\" y \"Revisión final\", lector de códigos, una línea por insumo con lo último contado arriba (\"Contados recientemente\") y varias cantidades por insumo (chip \"N cantidades\", \"+\"), administrar códigos en la hoja \"Códigos de barras\" del menú ⋯ de Existencias y de cada fila del conteo (principal, editar, pasar a otro insumo, \"Quitar\", \"Pasárselo a este insumo\"), qué hacer con un código que no es de ningún insumo o es de uno que no está en el conteo (\"Vincular a un insumo\", \"Crear insumo con este código\", restaurar, \"Deshacer\" / \"Corregir\"), \"Nuevo insumo\" desde el conteo, lista de conteos (\"Continuar\", \"Ver\", \"Cargar más\"), \"Guardar borrador\" (cierra y avisa), \"Ver preliminar\", \"Iniciar conteo definitivo\" (solo pide recontar lo que tuvo diferencia, no se contó o tuvo movimientos; \"Confirmados del preliminar\", \"Recontar todo\"), \"Confirmar y ajustar inventario\", \"Borrar conteo\" y \"Reiniciar conteo definitivo\" si el inventario cambió.",
    },
    {
      slug: "notas-credito-de-proveedores",
      title: "Registra las notas crédito de tus proveedores",
      covers:
        "Compras › \"Notas crédito\": tipos (\"Acuerdo comercial\" con \"Concepto o acuerdo\", \"Descuento comercial\", \"Pronto pago\", \"Devolución\" con sus insumos), \"Leer nota con IA\" y el aviso de \"Cargar factura\" cuando el documento es una nota, CUDE, IVA discriminado o no, \"Cuenta contable\", \"Cómo se aplica\" (Automático, Elegir, Saldo a favor), el saldo a favor (al recibir, en el detalle de la compra, \"Aplicar saldo a facturas\", \"Registrar reintegro\"), \"Anular nota\", y su efecto en contabilidad, impuestos, cartera y el reporte.",
    },
    {
      slug: "pagar-a-proveedores",
      title: "Paga a tus proveedores con comprobante de egreso",
      covers:
        "Compras › \"Pagos\" y \"Pagar a proveedor\" (también desde Cartera): lo pendiente FIFO por vencimiento, notas crédito y anticipos que se cruzan primero, vista previa (\"Total pendiente\", \"Notas crédito aplicadas\", \"Neto a pagar\", \"Estás pagando\"), desmarcar y reordenar, pago parcial, excedente como anticipo, comprobante CE imprimible, \"Registrar pago\" de la compra como comprobante, \"Anular comprobante\" y la contabilidad.",
    },
    {
      slug: "ordenes-de-compra",
      title: "Haz órdenes de compra, recibe la mercancía y paga a tus proveedores",
      covers:
        "\"Nueva orden\" (de la lista de precios o sin presentación, \"Impuesto\" por línea: IVA, impuesto al consumo en % o valor, o los dos; descuentos por línea y sobre el total; \"Ya recibí esta mercancía\" con factura, vencimiento y retenciones), \"Sugerir por reorden\" (requiere Inventario y proveedor preferido), estados, \"Enviar por WhatsApp\" / \"Imprimir\" / \"Marcar enviada\", \"Anular orden\", \"Recibir mercancía\" (parcial, con descuento de la factura por línea y sobre el total, impuesto de la factura en la primera entrega de la línea), \"Impuestos y retenciones\" (sugeridas con los conceptos activos y el umbral UVT, editables, por entrega), \"Por pagar\", \"Registrar pago\" (\"Se pagó desde\"), \"Pagar saldo\" y \"Editar factura\".",
    },
    {
      slug: "cargar-facturas-de-compra",
      title: "Registra una compra subiendo la factura",
      covers:
        "\"Cargar factura\" (PDF o imagen hasta 15 MB), \"Revisar factura\", crear proveedor o insumo al vuelo, \"Recordar esta relación…\", retenciones, cuenta de cobro, \"Solo crear borrador\" o \"Crear y recibir\", impuestos por línea (\"Impuestos incluidos en este importe\", impuesto al consumo), descuentos del proveedor (\"Descuento de la línea\", \"Descuento sobre el total\", qué lee la IA y cuándo avisa) y \"Sugerir retenciones\".",
      legacy:
        "En Compras subís una foto o PDF y la IA extrae proveedor, insumos, cantidades e impuestos para que los revises antes de guardar.",
    },
  ],

  /* ─────────────────────────── facturacion ─────────────────────────── */
  facturacion: [
    {
      slug: "impuesto-de-ventas",
      title: "Configura el impuesto de ventas",
      covers:
        "\"Ninguno\", \"Impuesto al consumo (INC)\" o \"IVA\" y la \"Tarifa (%)\", que va incluido en el precio; aplica a lo que se facture desde que se guarda (también a las cuentas abiertas), lo emitido a la DIAN no cambia, y el impuesto propio de los cargos que no salen de la carta.",
    },
    {
      slug: "resolucion-de-facturacion",
      title: "Carga tu resolución de numeración",
      covers:
        "Campos de la resolución (número, prefijo, correo de recepción, rango, vigencia, fecha, \"Próximo consecutivo a emitir\"), el aviso del dato viejo de Identidad, los avisos de \"Quedan … números\" y rango agotado (las ventas quedan esperando y salen solas al cargar la resolución nueva, con su clave técnica) y que existe con o sin facturación electrónica.",
    },
    {
      slug: "activar-la-facturacion-electronica",
      title: "Activa la facturación electrónica con la DIAN",
      covers:
        "Requisitos (módulo, habilitación en el portal DIAN, certificado, credenciales), datos del Emisor de Identidad, \"Certificado digital\", \"Credenciales DIAN\" y \"Ambiente\", \"Correr set de pruebas\", \"Consultar estado\", estados \"Pendiente\" / \"En pruebas\" / \"Habilitado\" y el paso a \"Producción\".",
    },
    {
      slug: "emision-automatica-de-facturas",
      title: "Cómo se emiten tus facturas y qué hacer si se frenan",
      covers:
        "Con facturación electrónica toda venta cobrada se factura sola (personalizada a nombre del cliente o a consumidor final; cortesías y $0 no; productos en $0 fuera de la factura, como nota \"Sin costo\"), fecha en hora de Colombia, impuesto congelado, estados DIAN de la lista de Facturas, reintentos automáticos, avisos de facturas frenadas por configuración o rango, \"Reintentar emisión\", y las rechazadas con causa conocida (producto en $0, regla 90 «documento procesado anteriormente», respuestas temporales de la DIAN): \"Reenviar a la DIAN\" con el mismo número y \"Consultar en la DIAN\" por CUFE.",
    },
    {
      slug: "solicitudes-de-factura",
      title: "Revisa tus facturas y las solicitudes de factura",
      covers:
        "La pantalla Facturas. Con facturación electrónica: lista \"Facturas electrónicas\" (columnas, filtros \"Estado DIAN\" / \"Desde\" / \"Hasta\" / \"Buscar\", acciones por fila, aviso de rechazadas y de clientes que pidieron factura después de emitida a consumidor final). Sin ella: solicitudes \"Pendientes\" / \"Ya generadas\", \"Copiar datos\", \"✓ Marcar como generada\", \"Rechazar\" e \"Imprimir en datáfono\".",
    },
    {
      slug: "factura-manual",
      title: "Crea una factura manual sin mesa",
      covers:
        "\"Nueva orden\" → \"Factura manual\" o el botón en Mesas, \"Agregar platos\" y \"Agregar cargo o servicio\" con su impuesto, \"Identificar cliente\" (identificación sin dígito de verificación) o consumidor final, \"Cobrar la cuenta\" y \"Descartar factura manual\".",
    },
    {
      slug: "imprimir-y-enviar-facturas",
      title: "Imprime, reimprime y envía facturas por correo",
      covers:
        "Impresión automática por el agente al aceptarla la DIAN (o del comprobante sin facturación electrónica), factura genérica sin correo y personalizada, impresora de facturas, \"Ver factura\" / \"Reimprimir factura\" en Órdenes y en Facturas, \"Reenviar por correo\" (solo aceptadas) y el error cuando nadie pidió factura.",
    },
    {
      slug: "notas-credito",
      title: "Emite una nota crédito electrónica",
      covers:
        "\"Numeración de notas crédito\" (prefijo NC, consecutivo), buscar la factura o llegar desde \"Anular con nota crédito\", ajuste total o parcial, \"Motivo DIAN\", \"Confirmar y enviar a DIAN\", estados, PDF / XML, contabilización, \"Descartar\" y \"Descartar y emitir de nuevo\" para rechazadas o no recibidas, \"Ver descartadas\" y el conflicto de numeración con otra serie (NC / NCM).",
    },
    {
      slug: "clientes-de-facturacion",
      title: "Crea clientes para facturar",
      covers:
        "\"Clientes para facturación\": \"Crear cliente\", tipo y número de documento (NIT sin dígito de verificación), correo y teléfono, \"Crédito\" (límite, plazo, \"Abonar\", \"Estado de cuenta\", deuda vencida), \"Descuento\" comercial, editar; buscar, filtrar (tipo, condición), ordenar y paginar, resumen de deuda; la pestaña de comensales registrados y su búsqueda.",
    },
    {
      slug: "documento-soporte",
      title: "Genera el documento soporte de compras y gastos",
      covers:
        "Documento soporte en adquisiciones a no obligados a facturar (Res. DIAN 000167/2021): pasos del dueño en el portal DIAN (modo de operación software propio, Software ID/PIN, TestSetId, set de 2 DS + 1 nota de ajuste, autorización de numeración tipo \"Documento soporte\" Formato 1876 y asociarla al software), \"Documento soporte electrónico\" en Facturación DIAN, marcar al proveedor como no obligado y sus datos (NIT, municipio, código postal, exterior), \"Generar documento soporte\" desde Gastos y Compras, plazo (por operación / acumulado semanal, 6 días), retenciones informadas y ReteICA no, estados, \"Reenviar a la DIAN\" con el mismo número, representación gráfica y XML, \"Nota de ajuste\" y que no crea asientos.",
    },
  ],

  /* ─────────────────────── contabilidad-y-reportes ─────────────────────── */
  "contabilidad-y-reportes": [
    {
      slug: "como-funciona-la-contabilidad",
      title: "Entiende cómo funciona la contabilidad en MESAPAY",
      covers:
        "El módulo y quién lo ve, los menús Contabilidad y Reportes, \"Todos los reportes\", las pestañas de \"Contabilidad\" con el selector de mes, el asiento resumen mensual por origen y la regla clave: los asientos del mes se crean con \"Generar / actualizar asientos\".",
      legacy:
        "El P&L mensual muestra ventas, CMV, gastos, impuestos y utilidad. Podés descargar el Excel para el contador.",
    },
    {
      slug: "registrar-gastos",
      title: "Registra gastos con impuestos, retenciones y gastos recurrentes",
      covers:
        "\"Nuevo gasto\" simple (categoría, monto, fecha), proveedor con autocompletado y \"Crear proveedor\" sin salir del gasto (NIT con DV, tipo de persona, duplicados), \"Documento soporte\" (tipo, número, foto/PDF, \"Leer con IA\"), \"Impuestos y retenciones\" (descuento, IVA impreso o por tarifa, INC, retenciones sugeridas con UVT, Total a pagar y Costo del gasto, IVA descontable o no), cuenta y centro de costos, \"Ya está pagado\" o vencimiento, recurrentes que recalculan retenciones, y cómo entran a los asientos, la cartera, impuestos y exógena.",
    },
    {
      slug: "pyg-y-libros-del-mes",
      title: "Lee el PYG del mes y exporta los libros",
      covers:
        "PYG en vivo (ventas, CMV real, mermas, gastos, costo laboral, prime cost, ventas por categoría, impuestos) y Libros de ventas (con notas crédito del mes) y compras, con \"Exportar\" (Excel o PDF) del PYG, de cada libro y del libro de gastos, y \"Descargar Excel para el contador\"; diferencia con el estado de resultado.",
    },
    {
      slug: "plan-de-cuentas",
      title: "Ajusta el plan de cuentas",
      covers:
        "PUC NIIF Grupo 2, \"Nueva cuenta\" con \"Sugerir con IA\", \"Agregar auxiliar\" y el traslado de movimientos, \"Importar el plan de cuentas de mi contador\", \"Exportar\" (Excel reimportable o PDF) y desactivar.",
    },
    {
      slug: "cerrar-el-mes-contable",
      title: "Genera los asientos y cierra el mes",
      covers:
        "\"Generar / actualizar asientos\", el \"Cuadra\" de la pestaña Estados, \"Cierre de período\": \"Cerrar mes\" en orden, numeración de comprobantes, candado, \"Reabrir último mes\" y el asiento de \"Cierre del ejercicio\".",
    },
    {
      slug: "comprobantes-contables",
      title: "Crea, edita o reversa comprobantes contables",
      covers:
        "Lista y filtros, \"Nuevo comprobante\" de partida doble con tercero y centro, \"Cuadrado ✓\", numeración al cerrar el mes, cuándo se puede editar, eliminar o \"Reversar\", \"Exportar\" (Excel o PDF) y los errores frecuentes.",
    },
    {
      slug: "conciliacion-bancaria",
      title: "Concilia el extracto del banco",
      covers:
        "Pestaña Bancos: pegar el extracto en \"Importar extracto\" (texto, no archivo; con títulos se leen valor, débito/crédito y saldo; repegar no duplica), \"Cuenta del banco\", \"Contabilizar\" o \"Ignorar\" contra cuentas de ingreso, gasto o costo, reglas \"Si la descripción contiene…\" con \"Aplicar reglas\", meses cerrados y qué ignorar para no duplicar.",
    },
    {
      slug: "activos-fijos-y-diferidos",
      title: "Deprecia activos fijos y amortiza diferidos",
      covers:
        "\"Nuevo activo\" (vida útil, salvamento, cuentas), depreciación en línea recta desde el mes siguiente, proyección, \"Dar de baja\" y \"Reactivar\" (la compra y el retiro van por comprobante manual); \"Nuevo diferido\" (gasto o ingreso por anticipado), asiento inicial, amortización mensual, proyección y baja.",
    },
    {
      slug: "presupuestos-y-centros-de-costos",
      title: "Arma presupuestos y usa centros de costos",
      covers:
        "\"Agregar presupuesto\" por cuenta o prefijo, general o por centro, \"Aplicar a todos los meses del año\", ejecución del mes con semáforo, borrar (el de todo el año se borra en todos los meses) y crear o desactivar centros de costos.",
    },
    {
      slug: "impuestos-y-retenciones",
      title: "Revisa tus impuestos y registra su pago",
      covers:
        "Pestaña Impuestos (impuestos del mes netos de notas crédito y devoluciones, con el bruto cuando algo restó; conceptos de retención —crear desde el catálogo del año o personalizados, editar, desactivar, borrar los no usados— y UVT, \"Registrar pago\"), \"Impuestos del período\" (resumen para la DIAN con semáforo contra el libro y tendencia, despliegue por impuesto → origen y tarifa / tipo de asiento → auxiliares con documento y asiento, exportar a Excel, \"Revisar antes de declarar\"); «Impuestos detallados» quedó dentro; que no reemplaza la declaración.",
    },
    {
      slug: "informacion-exogena",
      title: "Prepara la información exógena para la DIAN",
      covers:
        "\"Información exógena\": año gravable, formatos 1001–1012 y 2276 (notas crédito con el tercero de su factura; 1008 con las ventas a crédito a clientes y los bonos), \"Incidencias\" que bloquean, \"Corregir\", \"Descargar Excel\" (mismos registros del XML, hojas Incidencias e Información; el 2276 sólo en Excel) y la flechita con \"Descargar XML\", captura manual 1010 / 1012, y el TXT 1001 de la pestaña Impuestos.",
    },
    {
      slug: "libros-y-estados-financieros",
      title: "Consulta los libros oficiales y los estados financieros",
      covers:
        "\"Libro diario\" (detallado o resumido), \"Libro mayor\", \"Balance de prueba\" (niveles PUC), \"Estado de resultado\" y \"Estado de situación financiera\": filtros, exportar a Excel o PDF, impresión, verificación de cuadre, de una cifra a su detalle, y la pestaña Estados de Contabilidad.",
    },
    {
      slug: "cartera",
      title: "Revisa tus cuentas por cobrar y por pagar",
      covers:
        "\"Cartera (CxC/CxP)\": pestañas, \"Corte hasta\", antigüedad por tercero, extracto del tercero, de dónde salen los saldos (ventas a crédito, bonos, compras, gastos, notas crédito) y dónde se registran los abonos.",
    },
    {
      slug: "informe-de-proveedores",
      title: "Saca el informe de proveedores",
      covers:
        "\"Informe de proveedores\" (Reportes, o junto a Compras sin contabilidad; enlaces desde Compras y Proveedores): NIT con tipo y DV, condición de pago (contado / crédito N días), promedio mensual = total del período ÷ meses del período (últimos 12 o 6 meses completos, año en curso, rango de meses; aviso con el mes en curso), valores en costo o total facturado, incluir gastos, total, facturas, última compra y saldo por pagar (el de Cartera), buscar, filtrar, ordenar, páginas y \"Descargar Excel\" con la flechita para CSV.",
    },
    {
      slug: "analizar-las-ventas",
      title: "Analiza tus ventas",
      covers:
        "\"Análisis de ventas\" (Negocio, Reportes › Comerciales, \"Ver análisis\" del Resumen y \"Analizar este día\" del cierre): períodos en días operativos y \"Comparar con\"; filtros de canal, mesero, categoría, producto, método de pago, mesa, día y hora; qué es venta neta, bruta, impuestos, descuentos y cortesías, notas crédito y reembolsos, ticket y duración de la mesa; tendencia, \"Día y hora\", productos y categorías, modificadores, ingeniería de menú (cuándo el costo es confiable), equipo, pagos y canales; clic para filtrar, migas, \"Cuentas del día\" y \"Exportar a Excel\" / \"Exportar CSV\".",
    },
    {
      slug: "reporte-de-comisiones",
      title: "Liquida las comisiones de ventas de tus meseros",
      covers:
        "\"Comisiones de ventas\": resumen por persona, detalle cuenta a cuenta, CSV, cómo se calcula la base (sellada al cobrar), a quién se asigna, que las devoluciones no se descuentan solas y \"Mis comisiones\" en la app del mesero.",
    },
    {
      slug: "pulso",
      title: "Pregúntale a Pulso agente IA sobre tu negocio",
      covers:
        "El asistente \"Pulso agente IA\": preguntas sugeridas, qué datos usa y cuáles no, en qué planes está, el límite diario de preguntas y el historial de conversaciones (reabrir y borrar).",
    },
  ],

  /* ─────────────────────────── equipo-y-nomina ─────────────────────────── */
  "equipo-y-nomina": [
    {
      slug: "crear-el-equipo",
      title: "Registra a tu equipo y sus salarios",
      covers:
        "\"Nuevo empleado\": cargo, \"Salario básico mensual\" y \"Valor hora ordinaria\" (salario ÷ divisor, solo para recargos), usuario del app, \"Horario de plantilla\", registro facial y desactivar en vez de eliminar.",
    },
    {
      slug: "turnos-y-asistencia",
      title: "Planea los turnos y controla la asistencia",
      covers:
        "\"Semana\" (\"Nuevo turno\", \"Copiar semana anterior\", \"Aplicar plantilla\"), \"Hoy\" (\"Entró\" / \"Salió\", \"Turno extra\"), \"Revisiones\", ajustes de recargos, divisor y \"Asistencia estricta\", y \"Descargar reporte\".",
    },
    {
      slug: "kiosko-de-asistencia",
      title: "Instala y usa el kiosko de asistencia",
      covers:
        "Tablet con \"MP Asistencia\", \"Entrada\" / \"Salida\" con la cámara, reconocimiento en el dispositivo, \"¿Quién eres?\" cuando no reconoce y los errores frecuentes.",
    },
    {
      slug: "liquidar-la-nomina",
      title: "Liquida la nómina del mes",
      covers:
        "\"Liquidar / actualizar nómina\", devengados, deducciones, aportes y provisiones, \"Parámetros\", el asiento contable y que las cifras son de referencia.",
    },
    {
      slug: "comisiones-de-meseros",
      title: "Configura las comisiones de los meseros",
      covers:
        "\"Comisión (%)\" en \"Mesas por mesero\", que se fija al cobrar cada cuenta, la base sin propina ni impuesto, a quién se le asigna la cuenta y \"Mis comisiones\" en la app del mesero; el reporte \"Comisiones de ventas\" (requiere contabilidad) y que no entra en la nómina.",
    },
  ],

  /* ─────────────────────────── pagos-en-linea ─────────────────────────── */
  "pagos-en-linea": [
    {
      slug: "activar-pagos-en-linea",
      title: "Activa los pagos en línea",
      covers:
        "\"Activar pagos\": los siete documentos (máx. 10 MB, PDF/JPG/PNG/WebP, composición accionaria de menos de 90 días), lectura con IA del RUT y de la certificación bancaria, representante legal a mano, titular igual al RUT, \"Enviar solicitud\", el formulario de alta que MESAPAY entrega solo a Kushki, y los estados (\"En revisión\", \"Entrega pendiente a Kushki\", \"¡Listo para cobrar!\", \"Solicitud rechazada\"), con \"Editar documentos\" y \"Reenviar solicitud\" durante la revisión.",
    },
    {
      slug: "medios-de-pago-en-linea",
      title: "Tarjeta, PSE y Apple Pay para tus clientes",
      covers:
        "Qué medios ve el comensal y quién los habilita (MESAPAY), Apple Pay solo en Safari de iPhone o Mac y si MESAPAY lo activa, y los medios del depósito de reservas.",
    },
    {
      slug: "wallet-y-transferencias",
      title: "Tu saldo en Wallet y las transferencias al banco",
      covers:
        "\"Saldo disponible\" y \"Pendiente\", \"Pasar al banco\", \"Transferir a otra cuenta\", la lista \"Transferencias\" con sus estados, y que \"Dispersión automática\" hoy solo guarda la preferencia.",
    },
    {
      slug: "bonos-empresariales",
      title: "Bonos empresariales: configura y emite",
      covers:
        "\"Modo de cobro\" (\"Prepago\" / \"A crédito\"), valores por defecto, \"Emitir bonos\", lotes y sus estados, cancelar bonos o lotes y cómo los redimen los invitados.",
    },
    {
      slug: "corte-de-bonos",
      title: "Cierra el corte de bonos y cobra lo usado",
      covers:
        "\"Bonos usados y corte\": filtros, redenciones, \"Exportar CSV\", \"Cerrar corte\", \"Cortes\" y \"Reenviar correo\".",
    },
    {
      slug: "links-de-pago",
      title: "Links de pago de bonos",
      covers:
        "Que los links de pago se crean solos con los bonos (lote prepago o corte a crédito), qué ve la empresa al pagar (tarjeta, PSE, Apple Pay) y cuando un link ya no está disponible.",
    },
  ],

  /* ─────────────────────────── impresion-y-equipos ─────────────────────────── */
  "impresion-y-equipos": [
    {
      slug: "como-imprimir-las-comandas",
      title: "Elige cómo imprimir las comandas",
      covers:
        "Las dos formas (programa de impresión o pestaña del navegador), \"Impresión de tickets\" en Estaciones con \"Marchar automáticamente\" y ancho del papel, la pestaña \"Impresora — Cocina\" / \"Bar\" con \"Imprimir prueba\" e impresión silenciosa, y los avisos de impresión sin impresora.",
    },
    {
      slug: "instalar-el-agente-de-impresion",
      title: "Instala el programa de impresión en el computador",
      covers:
        "Descarga y aviso de Windows, carpeta fija, servicio (install / start / query), vincular con el token \"mpa_\" desde \"Impresoras de red\", agregar cada impresora (IP, puerto, estación, ancho), \"Imprimir prueba\" y fijar la IP.",
    },
    {
      slug: "impresoras-de-red",
      title: "Revisa tus impresoras desde el panel",
      covers:
        "\"Impresoras de red\": computadores y su estado (\"Responde\", \"Sin responder\", \"Nunca se conectó\"), \"Revocar\" y \"Eliminar equipo\", impresoras reportadas (\"Apagar\" / \"Encender\", \"Imprimir prueba\"), \"Últimos trabajos\" y \"Reimprimir\", y la sección \"Facturas\".",
    },
    {
      slug: "cuando-no-imprime",
      title: "Qué hacer cuando no sale una comanda o una factura",
      covers:
        "Diagnóstico por el bloque Estado del programa, sin conexión, token rechazado, impresora sin papel o en otra red, IP cambiada, todo en cero (categorías sin estación), servicio detenido y el archivo de registro para soporte.",
    },
    {
      slug: "imprimir-en-este-dispositivo",
      title: "Imprime en la impresora de caja o en este dispositivo",
      covers:
        "«Imprimir en: Impresora de caja · Este dispositivo» en la factura, la precuenta, el cierre de turno y el datáfono (Mesas en vivo), «Impresora de caja · Datáfono · Este dispositivo» (Datáfono sólo con datáfonos Kushki; el usuario Datáfono ve Impresora de caja · Este dispositivo, que imprime en su datáfono), el papel fijo de 55 mm, el datáfono que imprime por Kushki (y «¿Cuál es este datáfono?»), la vista lista para imprimir en celulares y computadores con «Volver», y qué hacer si la impresión no abre (la app instalada de Firefox anterior a la 114), que cada equipo recuerda la última opción por comercio, el valor de la primera vez (Datáfono → este dispositivo), qué pasa en cada opción, reintentar o cambiar de destino, y activar una vez el servicio de impresión de Android para la impresora integrada (Sunmi P3).",
    },
    {
      slug: "datafonos",
      title: "Configura los datáfonos del comercio",
      covers:
        "\"Datáfonos\" (solo con datáfono Kushki activo): \"Llave Privada Card Present\" (enmascarado, no es el Merchant ID), \"Agregar datáfono\" con serial, \"Activo\" / \"Inactivo\", elegir \"¿A qué datáfono?\" al cobrar (son del comercio, no de un mesero), el usuario Datáfono y su pantalla \"Mesas en vivo\", y el datáfono propio del comercio.",
    },
    {
      slug: "tablet-de-cocina-y-bar",
      title: "Usa una tablet como pantalla de cocina o bar",
      covers:
        "Usuario con rol Cocina o Bar, entrar desde la tablet, instalar \"MP COCINA\" / \"MP BAR\", usarla en horizontal, activar el sonido de pedidos nuevos y mantenerla encendida.",
    },
    {
      slug: "copias-de-seguridad",
      title: "Crea y restaura copias de seguridad",
      covers:
        "Qué guarda y qué no, copia automática diaria (4:00 a. m.) y manuales (hasta 5), 7 días de vigencia, \"Restaurar\" con la palabra RESTAURAR y la copia previa, \"Eliminar\" y los casos en que no se puede restaurar.",
    },
  ],
};

/** Todos los slugs del outline, en orden. */
export function outlineSlugs(): string[] {
  return Object.values(HELP_OUTLINE).flatMap((list) => list.map((e) => e.slug));
}

/** Categoría a la que pertenece un slug, o null si no está en el outline. */
export function outlineCategoryOf(slug: string): HelpCategoryId | null {
  for (const [cat, list] of Object.entries(HELP_OUTLINE)) {
    if (list.some((e) => e.slug === slug)) return cat as HelpCategoryId;
  }
  return null;
}
