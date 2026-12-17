// Tabla de casos del buscador de insumos parecidos: nombres realistas de un
// restaurante en Colombia. La usan la prueba de la tabla y la medición del
// emparejador anterior.
import type { CatalogIngredient } from "./ingredientCandidates";

/** Catálogo de fondo: un restaurante colombiano típico. */
export const BACKGROUND = [
  // Lácteos
  "Leche entera", "Leche deslactosada", "Crema de leche", "Queso campesino", "Queso parmesano",
  "Mantequilla sin sal", "Yogurt griego",
  // Carnes y mar
  "Pechuga de pollo", "Muslo de pollo", "Lomo de res", "Carne molida de res", "Costilla de cerdo",
  "Tocineta ahumada", "Chorizo santarrosano", "Salmón fresco", "Camarón tigre", "Jamón de cerdo",
  // Verduras y frutas
  "Tomate chonto", "Cebolla cabezona blanca", "Cebolla larga", "Pimentón rojo", "Zanahoria",
  "Papa pastusa", "Papa criolla", "Aguacate hass", "Limón tahití", "Cilantro", "Lechuga crespa", "Champiñón",
  // Abarrotes
  "Arroz blanco", "Azúcar refinada", "Sal refinada", "Aceite de girasol", "Harina de trigo",
  "Frijol cargamanto", "Huevo AA", "Salsa de tomate", "Mayonesa", "Pan de hamburguesa",
  // Licores y bebidas
  "Aguardiente Antioqueño tapa azul", "Ron Viejo de Caldas 3 años", "Cerveza Club Colombia dorada",
  "Ginebra Gordons", "Whisky Old Parr 12 años", "Cerveza Águila 330 ml", "Coca-Cola 400 ml",
  // Desechables
  "Vaso desechable 7 oz", "Servilleta de mesa", "Contenedor icopor J1", "Pitillo", "Tapa plástica 082", "Papel aluminio",
  // Aseo
  "Detergente en polvo", "Blanqueador", "Jabón líquido de manos", "Desinfectante", "Esponja de brillo",
  // Subrecetas
  "Sub Salsa Queso Azul", "Sub Hogao", "Sub Salsa BBQ",
];

export const NOISE = ["Detergente en polvo", "Servilleta de mesa", "Papel aluminio", "Cilantro", "Arroz blanco", "Sub Hogao"];

export function catalogOf(names: string[]): CatalogIngredient[] {
  return [...new Set(names)].map((name, index) => ({ id: `ing-${index}-${name}`, name, measureKind: "count" as const }));
}

/**
 * (a) Mismo insumo con otro nombre: debe salir como candidato. Solo se
 * empareja solo si es EL MISMO NOMBRE normalizado (lo comprueba la prueba).
 */
export const SAME: { target: string; text: string }[] = [
  { target: "Angelica Zapata Malbec", text: "ANGELICA ZAPATA MALBEC 750 ML" },
  { target: "Vino Angelica Zapata Malbec", text: "ANGELICA ZAPATA MALBEC 750 ML" },
  { target: "Angelica Zapata Malbec 750 ml", text: "ANGELICA ZAPATA MALBEC 750ML" },
  { target: "Limón tahití", text: "LIMONES TAHITI" },
  { target: "Queso mozzarella", text: "QSO MOZZ X 2.5KG" },
  { target: "Tomate chonto", text: "TOMATES CHONTO X KG" },
  { target: "Pechuga de pollo", text: "POLLO PECHUGA S/H X KG" },
  { target: "Champiñón", text: "CHAMPIÑONES TAJADOS X 500G" },
  { target: "Crema de leche", text: "CREMA LECHE ALPINA 1000ML" },
  { target: "Mantequilla sin sal", text: "MANTEQUILLA S/SAL X 500 GR" },
  { target: "Aguacate hass", text: "AGUACATE HASS GRANDE" },
  { target: "Cebolla cabezona blanca", text: "CEBOLLA CABEZONA BLANCA X ARROBA" },
  { target: "Papa pastusa", text: "PAPA PASTUSA BULTO X 50KG" },
  { target: "Aceite de girasol", text: "ACEITE GIRASOL PREMIER 3000 ML" },
  { target: "Azúcar refinada", text: "AZUCAR REFINADA INCAUCA X 2500 GR" },
  { target: "Arroz blanco", text: "ARROZ BLANCO DIANA X 25 KG" },
  { target: "Huevo AA", text: "HUEVOS AA X 30 UND" },
  { target: "Cerveza Club Colombia dorada", text: "CERV CLUB COLOMBIA DORADA LATA 330ML" },
  { target: "Aguardiente Antioqueño tapa azul", text: "AGTE ANTIOQUEÑO T/AZUL 750" },
  { target: "Ginebra Gordons", text: "GORDONS DRY GIN 700ML" },
  { target: "Whisky Old Parr 12 años", text: "WHISKY OLD PARR 12 AÑOS 750ML" },
  { target: "Ron Viejo de Caldas 3 años", text: "RON VIEJO DE CALDAS 3 AÑOS X 750 ML" },
  { target: "Vaso desechable 7 oz", text: "VASO DESECHABLE 7OZ X 50 UND" },
  { target: "Servilleta de mesa", text: "SERVILLETAS DE MESA FAMILIA X 300" },
  { target: "Tapa plástica 082", text: "TAPA PLASTICA 082 REF 204176" },
  { target: "Papel aluminio", text: "PAPEL ALUMINIO 30 CM X 100 MT" },
  { target: "Detergente en polvo", text: "DETERGENTE POLVO FAB 5 KG" },
  { target: "Blanqueador", text: "BLANQUEADOR CLOROX GALON" },
  { target: "Jabón líquido de manos", text: "JABON LIQUIDO MANOS 1L" },
  { target: "Esponja de brillo", text: "ESPONJAS BRILLO X 12" },
  { target: "Desinfectante", text: "DESINFECTANTE MULTIUSOS LAVANDA" },
  { target: "Carne molida de res", text: "CARNE DE RES MOLIDA" },
  { target: "Costilla de cerdo", text: "COSTILLAS CERDO X KG" },
  { target: "Lomo de res", text: "LOMO RES" },
  { target: "Salmón fresco", text: "SALMON FRESCO FILETE" },
  { target: "Camarón tigre", text: "CAMARONES TIGRE 16/20" },
  { target: "Cilantro", text: "CILANTRO MANOJO" },
  { target: "Lechuga crespa", text: "LECHUGA CRESPA VERDE" },
  { target: "Zanahoria", text: "ZANAHORIA X 1 KG" },
  { target: "Harina de trigo", text: "HNA TRIGO HAZ DE OROS X 500GR" },
  { target: "Frijol cargamanto", text: "FRIJOL CARGAMANTO ROJO" },
  { target: "Chorizo santarrosano", text: "CHORIZO SANTARROSANO X 10 UND" },
  { target: "Tocineta ahumada", text: "TOCINETA AHUMADA TAJADA 1KG" },
  { target: "Queso parmesano", text: "QUESO PARMESANO RALLADO 1 KG" },
  { target: "Yogurt griego", text: "YOGURT GRIEGO NATURAL ALPINA" },
  { target: "Coca-Cola 400 ml", text: "COCACOLA 400ML" },
  { target: "Pimentón rojo", text: "PIMENTON ROJO X KG" },
  { target: "Cebolla larga", text: "CEBOLLA LARGA JUNCA" },
  { target: "Leche entera", text: "LECHE ENTERA ALQUERIA 1100 ML BOLSA" },
  { target: "Leche deslactosada", text: "LECHE DESLACT ALPINA 1L" },
  { target: "Contenedor icopor J1", text: "CONTENEDOR ICOPOR J-1 X 50" },
  { target: "Pitillo", text: "PITILLOS NEGROS X 500" },
  { target: "Crema de leche", text: "CREMA DE LECHE 35% 1L" },
  { target: "Papa criolla", text: "PAPAS CRIOLLAS" },
  { target: "Queso campesino", text: "QUESO CAMPESINO COLANTA X LIBRA" },
  { target: "Muslo de pollo", text: "MUSLOS POLLO X KG" },
  { target: "Cerveza Águila 330 ml", text: "CERVEZA AGUILA LATA 330ML" },
  { target: "Salsa de tomate", text: "SALSA TOMATE FRUCO 4000G" },
  { target: "Mayonesa", text: "MAYONESA FRUCO GALON" },
  { target: "Jamón de cerdo", text: "JAMON CERDO ZENU X 1KG" },
  { target: "Pan de hamburguesa", text: "PAN HAMBURGUESA AJONJOLI X 12" },
  { target: "Queso Azul", text: "QUESO AZUL" },
  { target: "Zanahoria", text: "ZANAHORIAS" },
  // Antes «límites conocidos»; los recupera la clave por sonido y la errata.
  { target: "Sal refinada", text: "SAL REFISAL 1 KG" },
  { target: "Aguacate hass", text: "AGUACATES HAS" },
  { target: "Limón tahití", text: "LIMON TAITI" },
  { target: "Mozzarella", text: "QUESO MOZARELLA X KG" },
];

/** (b) Variante distinta: el catálogo solo tiene `variant`; nunca se empareja sola. */
export const VARIANTS: { variant: string; text: string }[] = [
  { variant: "Vino Malbec 375 ml", text: "VINO MALBEC 750ML" },
  { variant: "Angelica Zapata Malbec 375 ml", text: "ANGELICA ZAPATA MALBEC 750 ML" },
  { variant: "Tapa plástica 082", text: "TAPA PLASTICA 083" },
  { variant: "Ron Viejo de Caldas 3 años", text: "RON VIEJO DE CALDAS 5 AÑOS" },
  { variant: "Leche entera", text: "LECHE DESLACTOSADA ALQUERIA" },
  { variant: "Pimentón rojo", text: "PIMENTON VERDE" },
  { variant: "Pollo crudo", text: "POLLO COCIDO DESMECHADO" },
  { variant: "Sub Salsa Queso Azul", text: "QUESO AZUL" },
  { variant: "Sub Hogao", text: "HOGAO CASERO" },
  { variant: "Cerveza Águila 330 ml", text: "CERVEZA AGUILA 750 ML" },
  { variant: "Coca-Cola 400 ml", text: "COCA COLA 1.5 L" },
  { variant: "Queso azul", text: "QUESO BLANCO" },
  { variant: "Huevo AA", text: "HUEVO AAA" },
  { variant: "Café molido", text: "CAFE EN GRANO" },
  { variant: "Yogurt de fresa", text: "YOGURT MORA" },
  { variant: "Mantequilla sin sal", text: "MANTEQUILLA CON SAL" },
  { variant: "Pechuga de pollo", text: "MUSLO DE POLLO" },
  { variant: "Vaso desechable 7 oz", text: "VASO DESECHABLE 12 OZ" },
  { variant: "Huevo x 30", text: "HUEVO X 15" },
  { variant: "Whisky Old Parr 12 años", text: "WHISKY OLD PARR 18 AÑOS" },
  { variant: "Contenedor icopor J1", text: "CONTENEDOR ICOPOR J2" },
  { variant: "Arroz blanco", text: "ARROZ INTEGRAL" },
  { variant: "Vino tinto Gato Negro", text: "VINO BLANCO GATO NEGRO" },
  { variant: "Crema de leche 35%", text: "CREMA DE LECHE 18%" },
  { variant: "Papel aluminio 30 cm", text: "PAPEL ALUMINIO 45 CM" },
  { variant: "Salmón fresco", text: "SALMON CONGELADO" },
  { variant: "Aceite de oliva extra virgen 500 ml", text: "ACEITE OLIVA EXTRA VIRGEN 1000 ML" },
  { variant: "Cerveza Club Colombia dorada", text: "CERVEZA CLUB COLOMBIA NEGRA" },
  { variant: "Gaseosa Coca-Cola Zero", text: "GASEOSA COCA COLA ORIGINAL" },
  { variant: "Agua sin gas 600 ml", text: "AGUA CON GAS 600 ML" },
  { variant: "Aguardiente Antioqueño tapa azul", text: "AGUARDIENTE ANTIOQUEÑO TAPA ROJA" },
  { variant: "Queso Azul", text: "SUB SALSA QUESO AZUL" },
  // Revisión 2026-12-17 — palabras que cambian el producto (nunca automático).
  { variant: "Leche pasteurizada", text: "LECHE NO PASTEURIZADA" },
  { variant: "Cerveza alcoholica", text: "CERVEZA NO ALCOHOLICA" },
  { variant: "Envase retornable", text: "ENVASE NO RETORNABLE" },
  { variant: "Aceite refinado", text: "ACEITE NO REFINADO" },
  { variant: "Leche descremada", text: "LECHE SEMIDESCREMADA" },
  { variant: "Azucar", text: "AZUCAR LIGHT" },
  { variant: "Gaseosa cola", text: "GASEOSA COLA ZERO" },
  { variant: "Cerveza", text: "CERVEZA 0%" },
  { variant: "Pan", text: "PAN LIBRE DE GLUTEN" },
  { variant: "Queso 1/10 kg", text: "QUESO 1 10 kg" },
  // …y palabras reales que suenan igual (tampoco «parece el mismo»: ver pruebas).
  { variant: "Taza de cafe", text: "TASA DE CAFE" },
  { variant: "Vaso grande", text: "BAZO GRANDE" },
  { variant: "Pera fresca", text: "PERRA FRESCA" },
  { variant: "Barra chocolate", text: "VARA CHOCOLATE" },
  { variant: "Mermelada de baya", text: "MERMELADA DE VALLA" },
  { variant: "Leche de vaca", text: "LECHE DE BACA" },
];

/**
 * Revisión 2026-12-17 — lo que exige INTERPRETAR una abreviatura, una unidad
 * o una palabra ignorable: puede ser «parece el mismo», nunca automático.
 */
export const INTERPRETED: { target: string; text: string }[] = [
  { target: "Huevo 30 años", text: "HUEVO 30 A" },
  { target: "Aceite 1 L", text: "ACEITE 1000 ML" },
  { target: "Leche 1 l", text: "LECHE 1 LT" },
  { target: "Ron 12 años", text: "RON 12A" },
  { target: "Vino botella", text: "VINO BOT" },
  { target: "Agua gas", text: "AGUA CON GAS" },
  { target: "Gaseosa San Pellegrino", text: "GASEOSA S.PELLEGRINO" },
];

/**
 * Re-verificación 2026-12-17 — el automático es literal: ni raíces, ni
 * plurales, ni «x»/«por»/«y»/«en», ni fracciones partidas. Nunca automático.
 */
export const NEVER_AUTO: { target: string; text: string }[] = [
  { target: "Agua Bote", text: "AGUA BOT" }, { target: "Leche Lite", text: "LECHE LIT" },
  { target: "Salsa Mole", text: "SALSA MOL" }, { target: "Vino Rosé", text: "VINO ROS" },
  { target: "Pan de Paté", text: "PAN DE PAT" }, { target: "Café", text: "CAF" },
  { target: "Papa", text: "PAPAS" }, { target: "Tomate", text: "TOMATES" }, { target: "Sal", text: "SALES" },
  { target: "Huevo x 30", text: "HUEVO 30" }, { target: "Caja por 12", text: "CAJA 12" },
  { target: "Atún en aceite", text: "ATUN ACEITE" }, { target: "Ron y cola", text: "RON COLA" },
  { target: "Leche ½ L", text: "LECHE 1 2 L" },
  // Plural de vocal tónica: «parece el mismo», nunca automático.
  { target: "Ají", text: "AJÍES" }, { target: "Ají amarillo", text: "AJÍES AMARILLOS" }, { target: "Maní", text: "MANÍES" },
];

/** Misma escritura tras normalizar caracteres (NFKC, «½» = «1/2»): sí automático. */
export const SAME_WRITING: { target: string; text: string }[] = [
  { target: "Leche ½ L", text: "LECHE 1/2 L" }, { target: "Crema ¾ L", text: "CREMA 3/4 L" },
  { target: "Harina 1 kg", text: "HARINA 1㎏" }, { target: "Agua 500 ml", text: "AGUA 500㎖" },
  { target: "Harina 1 kg", text: "ＨＡＲＩＮＡ １ ＫＧ" }, { target: "Mora x kg", text: "MORA X KG" },
  { target: "Crema de leche", text: "CREMA LECHE" },
];

/** (c) Sin relación con nada del catálogo de fondo. */
export const UNRELATED = [
  "BOLSAS DE BASURA NEGRAS", "GUANTES DE NITRILO TALLA M", "VINAGRE BLANCO 3000 ML", "PAPEL HIGIENICO INSTITUCIONAL",
  "GAS PROPANO CILINDRO 100 LB", "HIELO EN BOLSA 5 KG", "CANELA EN ASTILLA 50 G", "MIEL DE ABEJAS 500 G",
  "ATUN EN ACEITE LOMITOS", "MANGUERA PARA GAS", "TRAPERO DE ALGODON", "CARBON VEGETAL BULTO",
  "EXTINTOR MULTIPROPOSITO", "TINTA PARA IMPRESORA TERMICA", "ROLLO PAPEL TERMICO 80MM", "UNIFORME CHEF TALLA L",
  "PILAS AA", "MENTA FRESCA", "BICARBONATO DE SODIO", "PALILLOS DE DIENTES",
];


/**
 * Pares del banco de pruebas real de un comercio (2026-12-17), con marcas
 * comerciales públicas. `first`: el insumo debe salir primero (fuerte o no);
 * `auto`: emparejar solo (mismo nombre normalizado).
 */
export const REAL_DUPLICATES: { target: string; text: string; expect: "auto" | "first" }[] = [
  { target: "MORA x kg", text: "Mora x kg", expect: "auto" },
  { target: "Emilio Moro", text: "EMILIO MORO", expect: "auto" },
  { target: "ANGELICA ZAPATA MALBEC 750 ML", text: "Angelica Zapata Malbec", expect: "first" },
  { target: "Ginebra Monkey 47 500ml", text: "Monkey Gin", expect: "first" },
  { target: "AGUA S.PELLEGRINO VIDRIO 505 ML", text: "Agua San Peregrino", expect: "first" },
  { target: "1800 Silver Bot", text: "TEQUILA RESERVA 1800 SILVER 750ML", expect: "first" },
  { target: "Rosaleda Cabernet Sauvignon", text: "ROSALEDA TTO CABERNET SAUVIG 750ML", expect: "first" },
  { target: "Mil 976 Tónica", text: "MIL976 AGUA TONICA 4PACK PINK", expect: "first" },
  { target: "Naranjada", text: "NARANJADA POSTOBON", expect: "first" },
  { target: "Leche Deslactosada", text: "Leche Semid Deslac", expect: "first" },
  { target: "Old Parr 12A Bot", text: "Old Parr 12a 375ml", expect: "first" },
];

/** Variantes reales que antes se emparejaban solas o salían «sin diferencia». */
export const REAL_VARIANTS: { variant: string; text: string; mustShow?: boolean }[] = [
  { variant: "Old Parr 12A Bot", text: "Old Parr 18 Años Bot" },
  { variant: "Jack Daniels Nro 7 Bot", text: "Jack Daniels Honey" },
  { variant: "Don Julio Blanco 375ML", text: "Don Julio Blanco Bot" },
  { variant: "Buchanans 12A Bot", text: "Buchanans 12 Años 375ML" },
  { variant: "Buchanans 12A Bot", text: "Buchanans 18 Años", mustShow: true },
  { variant: "Hendricks Bot", text: "Hendricks 350ML" },
  { variant: "Gordons Dry 1.5", text: "Gordons Dry 700ml" },
  { variant: "PORTACOMIDA P1", text: "PORTACOMIDA C1" },
  { variant: "Agua Hatsu", text: "Agua Hatsu con Gas" },
  { variant: "PAPA CRIOLLA", text: "Papa Criolla Balín" },
  { variant: "Bretaña", text: "Bretaña 1.5" },
  { variant: "LIMON TAHITI", text: "LIMON TAHITI BAR" },
  { variant: "Tapa Souffle", text: "Tapa Souffle 5.5 OZ" },
  { variant: "Aguardiente Azul Bot", text: "Aguardiente Azul Media", mustShow: true },
  { variant: "Smirnoff Vodka Bot", text: "Smirnoff Vodka Media", mustShow: true },
  { variant: "Santa Ema Merlot", text: "Santa Ema Merlot Gran Reserva", mustShow: true },
  { variant: "Sal Refisal", text: "Sal Refisal Ahumada", mustShow: true },
  { variant: "Luis Cañas Blanco", text: "Luis Cañas Crianza", mustShow: true },
  { variant: "BOLSA CIERRE", text: "BOLSA CIERRE 30X40 100U" },
];

/** (d) Parecidos absurdos: nunca un candidato fuerte (idealmente, ninguno). */
export const ABSURD: { other: string; text: string }[] = [
  { other: "Pulpo x Kg", text: "Pulpa Mango" },
  { other: "Pulpo x Kg", text: "Pulpa Mora" },
  { other: "Salsa B.B.Q.", text: "Salsa Soya" },
  { other: "Agua pet x 500ml", text: "Atún Lomitos Agua" },
  { other: "PERA", text: "Pan Perro Bimbo" },
  { other: "MORA x kg", text: "Alma Mora Chardonnay" },
  { other: "Posta x kg", text: "LA POSTA ARMANDO BONARDA 750" },
  { other: "TORONJA", text: "ALTA VISTA ESTATE TORRONTÉS 375 ML" },
  { other: "1800 Silver Bot", text: "Patron Silver" },
  { other: "Tapaboca Plástico", text: "TAPA PLASTICA 082 (CJX500U)" },
  { other: "Licor de Café", text: "Licor 43 Bot" },
  { other: "Leyda Blanca", text: "CEBOLLA BLANCA" },
  { other: "Aguardiente Verde Bot", text: "MANZANA VERDE" },
  { other: "PIÑA MIEL", text: "Miel de Abejas" },
];


/**
 * Textos típicos de factura frente a un catálogo real (2026-12-17):
 * `same` = fuerte «parece el mismo (escrito distinto)»; `variant` = propone ese
 * insumo como variante; `kind` / `kinds` = «mismo tipo de producto» débil;
 * `none-ok` = puede quedar sin candidatos (va al bloque de nuevos).
 */
export const INVOICE_TEXTS: { text: string; catalog: string[]; expect: "same" | "variant" | "kind" | "kinds" | "none-ok"; target?: string }[] = [
  { text: "LIMON TAITI", catalog: ["LIMON TAHITI", "LIMON TAHITI BAR", "Limonaria"], expect: "same", target: "LIMON TAHITI" },
  { text: "QUESO MOZARELLA X KG", catalog: ["Queso Mozzarella Tajado", "Queso Crema Colanta"], expect: "variant", target: "Queso Mozzarella Tajado" },
  { text: "AGUACATES HAS", catalog: ["AGUACATE CHOCKET"], expect: "kind", target: "AGUACATE CHOCKET" },
  { text: "SERVILLETAS FAMILIA X 300", catalog: ["SERVILLETA DE LUJO", "SERVILLETA FLIA 550U", "SERVILLETA ELITE 24X24", "SERVILLETA ELITE 33X33"], expect: "kinds" },
  { text: "HUEVOS AA X 30", catalog: ["Huevo Rojo", "Claras de Huevo"], expect: "kind", target: "Huevo Rojo" },
  { text: "ARROZ DIANA 25KG", catalog: ["Arroz Federal", "Arroz Arborio"], expect: "kinds" },
  { text: "LOMO DE RES", catalog: ["Solomo Extranjero", "Solomo Redondo Madurado x kg"], expect: "none-ok" },
  { text: "BOLSA BASURA NEGRA 90X110", catalog: ["Bolsa Yumbo", "Bolsa Trans", "BOLSA CIERRE"], expect: "none-ok" },
];
