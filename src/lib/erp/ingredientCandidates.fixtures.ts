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

/** (a) Mismo insumo. `auto: true` = además debe emparejarse solo (mismo núcleo, sin dudas). */
export const SAME: { target: string; text: string; auto?: boolean }[] = [
  { target: "Angelica Zapata Malbec", text: "ANGELICA ZAPATA MALBEC 750 ML", auto: true },
  { target: "Vino Angelica Zapata Malbec", text: "ANGELICA ZAPATA MALBEC 750 ML" },
  { target: "Angelica Zapata Malbec 750 ml", text: "ANGELICA ZAPATA MALBEC 750ML", auto: true },
  { target: "Limón tahití", text: "LIMONES TAHITI", auto: true },
  { target: "Queso mozzarella", text: "QSO MOZZ X 2.5KG" },
  { target: "Tomate chonto", text: "TOMATES CHONTO X KG", auto: true },
  { target: "Pechuga de pollo", text: "POLLO PECHUGA S/H X KG", auto: true },
  { target: "Champiñón", text: "CHAMPIÑONES TAJADOS X 500G" },
  { target: "Crema de leche", text: "CREMA LECHE ALPINA 1000ML", auto: true },
  { target: "Mantequilla sin sal", text: "MANTEQUILLA S/SAL X 500 GR", auto: true },
  { target: "Aguacate hass", text: "AGUACATE HASS GRANDE", auto: true },
  { target: "Cebolla cabezona blanca", text: "CEBOLLA CABEZONA BLANCA X ARROBA", auto: true },
  { target: "Papa pastusa", text: "PAPA PASTUSA BULTO X 50KG", auto: true },
  { target: "Aceite de girasol", text: "ACEITE GIRASOL PREMIER 3000 ML", auto: true },
  { target: "Azúcar refinada", text: "AZUCAR REFINADA INCAUCA X 2500 GR", auto: true },
  { target: "Arroz blanco", text: "ARROZ BLANCO DIANA X 25 KG", auto: true },
  { target: "Huevo AA", text: "HUEVOS AA X 30 UND", auto: true },
  { target: "Cerveza Club Colombia dorada", text: "CERV CLUB COLOMBIA DORADA LATA 330ML" },
  { target: "Aguardiente Antioqueño tapa azul", text: "AGTE ANTIOQUEÑO T/AZUL 750" },
  { target: "Ginebra Gordons", text: "GORDONS DRY GIN 700ML" },
  { target: "Whisky Old Parr 12 años", text: "WHISKY OLD PARR 12 AÑOS 750ML", auto: true },
  { target: "Ron Viejo de Caldas 3 años", text: "RON VIEJO DE CALDAS 3 AÑOS X 750 ML", auto: true },
  { target: "Vaso desechable 7 oz", text: "VASO DESECHABLE 7OZ X 50 UND", auto: true },
  { target: "Servilleta de mesa", text: "SERVILLETAS DE MESA FAMILIA X 300", auto: true },
  { target: "Tapa plástica 082", text: "TAPA PLASTICA 082 REF 204176", auto: true },
  { target: "Papel aluminio", text: "PAPEL ALUMINIO 30 CM X 100 MT", auto: true },
  { target: "Detergente en polvo", text: "DETERGENTE POLVO FAB 5 KG", auto: true },
  { target: "Blanqueador", text: "BLANQUEADOR CLOROX GALON" },
  { target: "Jabón líquido de manos", text: "JABON LIQUIDO MANOS 1L", auto: true },
  { target: "Esponja de brillo", text: "ESPONJAS BRILLO X 12", auto: true },
  { target: "Desinfectante", text: "DESINFECTANTE MULTIUSOS LAVANDA" },
  { target: "Carne molida de res", text: "CARNE DE RES MOLIDA", auto: true },
  { target: "Costilla de cerdo", text: "COSTILLAS CERDO X KG", auto: true },
  { target: "Lomo de res", text: "LOMO RES", auto: true },
  { target: "Salmón fresco", text: "SALMON FRESCO FILETE", auto: true },
  { target: "Camarón tigre", text: "CAMARONES TIGRE 16/20", auto: true },
  { target: "Cilantro", text: "CILANTRO MANOJO" },
  { target: "Lechuga crespa", text: "LECHUGA CRESPA VERDE", auto: true },
  { target: "Zanahoria", text: "ZANAHORIA X 1 KG", auto: true },
  { target: "Harina de trigo", text: "HNA TRIGO HAZ DE OROS X 500GR" },
  { target: "Frijol cargamanto", text: "FRIJOL CARGAMANTO ROJO" },
  { target: "Chorizo santarrosano", text: "CHORIZO SANTARROSANO X 10 UND", auto: true },
  { target: "Tocineta ahumada", text: "TOCINETA AHUMADA TAJADA 1KG", auto: true },
  { target: "Queso parmesano", text: "QUESO PARMESANO RALLADO 1 KG", auto: true },
  { target: "Yogurt griego", text: "YOGURT GRIEGO NATURAL ALPINA", auto: true },
  { target: "Coca-Cola 400 ml", text: "COCACOLA 400ML", auto: true },
  { target: "Mozzarella", text: "QUESO MOZARELLA X KG" },
  { target: "Pimentón rojo", text: "PIMENTON ROJO X KG", auto: true },
  { target: "Cebolla larga", text: "CEBOLLA LARGA JUNCA", auto: true },
  { target: "Sal refinada", text: "SAL REFISAL 1 KG" },
  { target: "Leche entera", text: "LECHE ENTERA ALQUERIA 1100 ML BOLSA", auto: true },
  { target: "Leche deslactosada", text: "LECHE DESLACT ALPINA 1L" },
  { target: "Contenedor icopor J1", text: "CONTENEDOR ICOPOR J-1 X 50", auto: true },
  { target: "Pitillo", text: "PITILLOS NEGROS X 500" },
  { target: "Crema de leche", text: "CREMA DE LECHE 35% 1L", auto: true },
  { target: "Papa criolla", text: "PAPAS CRIOLLAS", auto: true },
  { target: "Aguacate hass", text: "AGUACATES HAS" },
  { target: "Queso campesino", text: "QUESO CAMPESINO COLANTA X LIBRA", auto: true },
  { target: "Muslo de pollo", text: "MUSLOS POLLO X KG", auto: true },
  { target: "Cerveza Águila 330 ml", text: "CERVEZA AGUILA LATA 330ML", auto: true },
  { target: "Salsa de tomate", text: "SALSA TOMATE FRUCO 4000G", auto: true },
  { target: "Mayonesa", text: "MAYONESA FRUCO GALON" },
  { target: "Jamón de cerdo", text: "JAMON CERDO ZENU X 1KG", auto: true },
  { target: "Pan de hamburguesa", text: "PAN HAMBURGUESA AJONJOLI X 12", auto: true },
  { target: "Queso Azul", text: "QUESO AZUL", auto: true },
  { target: "Limón tahití", text: "LIMON TAITI" },
  { target: "Zanahoria", text: "ZANAHORIAS" , auto: true },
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
];

/** (c) Sin relación con nada del catálogo de fondo. */
export const UNRELATED = [
  "BOLSAS DE BASURA NEGRAS", "GUANTES DE NITRILO TALLA M", "VINAGRE BLANCO 3000 ML", "PAPEL HIGIENICO INSTITUCIONAL",
  "GAS PROPANO CILINDRO 100 LB", "HIELO EN BOLSA 5 KG", "CANELA EN ASTILLA 50 G", "MIEL DE ABEJAS 500 G",
  "ATUN EN ACEITE LOMITOS", "MANGUERA PARA GAS", "TRAPERO DE ALGODON", "CARBON VEGETAL BULTO",
  "EXTINTOR MULTIPROPOSITO", "TINTA PARA IMPRESORA TERMICA", "ROLLO PAPEL TERMICO 80MM", "UNIFORME CHEF TALLA L",
  "PILAS AA", "MENTA FRESCA", "BICARBONATO DE SODIO", "PALILLOS DE DIENTES",
];

