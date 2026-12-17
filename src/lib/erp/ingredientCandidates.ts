// Buscador de insumos parecidos — LÓGICA PURA y determinista (sin DB ni IA),
// la usan el servidor (emparejar facturas, barrera al crear insumos) y el
// navegador (aviso al escribir el nombre de un insumo nuevo).
//
// Dado un texto (la descripción de una factura o el nombre que se va a
// crear) y el catálogo del comercio, devuelve los insumos más parecidos con
// una puntuación, el motivo y las diferencias que los hacen «posible
// variante distinta». La regla de oro: un emparejamiento automático
// equivocado es tan grave como un duplicado. Por eso:
//   - el texto se separa en NÚCLEO (lo que nombra el producto) y medidas,
//     números, empaque y códigos del proveedor;
//   - una diferencia de medida (375 ml / 750 ml), de número (082 / 083), de
//     edad (3 / 5 años), de variante (entera / deslactosada, roja / verde,
//     cruda / cocida…) o de subreceta («Sub …») NUNCA se empareja sola;
//   - solo es «inequívoco» el mismo núcleo, palabra por palabra, sin
//     diferencias y con un único candidato.

export type CandidateMeasureKind = "mass" | "volume" | "count";

export type CatalogIngredient = {
  id: string;
  name: string;
  measureKind: CandidateMeasureKind;
  /** false = archivado: es candidato, pero marcado (y nunca automático). */
  active?: boolean;
};

/** Señales del proveedor de la factura (opcionales). */
export type SupplierSignals = {
  /** Insumos que este proveedor ya vende (lista de precios). */
  ingredientIds?: Iterable<string>;
  /** Otros textos de factura de este proveedor ya asociados a un insumo. */
  aliases?: { text: string; ingredientId: string }[];
};

export type CandidateReason =
  | "same_name"
  | "same_core"
  | "spelling"
  | "abbreviation"
  | "extra_words"
  | "missing_words"
  | "supplier_history"
  | "supplier_alias";

export type CandidateConflict =
  | { kind: "measure"; catalog: string; text: string }
  | { kind: "number"; catalog: string; text: string }
  | { kind: "variant"; catalog: string; text: string }
  | { kind: "subrecipe" }
  | { kind: "without"; word: string };

export type IngredientCandidate = {
  id: string;
  name: string;
  measureKind: CandidateMeasureKind;
  active: boolean;
  /** 0–1. Parecido del núcleo (más la señal del proveedor). */
  score: number;
  /** ≥ STRONG_SCORE: la barrera del servidor exige confirmar «es nuevo». */
  strong: boolean;
  /** Mismo núcleo palabra por palabra, sin diferencias. */
  sameCore: boolean;
  reasons: CandidateReason[];
  /** Diferencias que lo convierten en «posible variante distinta». */
  conflicts: CandidateConflict[];
};

export type CandidateSearch = {
  /** Nombre limpio para un insumo nuevo (núcleo + medida, sin empaque ni códigos). */
  cleanName: string;
  candidates: IngredientCandidate[];
  /** Emparejamiento inequívoco (regla conservadora), o null. */
  auto: IngredientCandidate | null;
};

/** A partir de aquí un insumo se muestra como candidato. */
export const CANDIDATE_MIN_SCORE = 0.55;
/** A partir de aquí la barrera del servidor no deja crear sin confirmación. */
export const STRONG_SCORE = 0.72;
/** Otro candidato sin diferencias por encima de esto impide el automático. */
const RIVAL_SCORE = 0.6;
const MAX_CANDIDATES = 5;

/* ─────────────────────────── Vocabulario ─────────────────────────── */

const STOPWORDS = new Set([
  "de", "del", "la", "las", "el", "los", "en", "y", "e", "o", "u", "a", "al", "para", "por", "x", "con",
  "tipo", "ref", "refer", "referencia", "cod", "codigo", "sku", "item", "marca", "plu", "art", "articulo",
  "presentacion", "pres", "nro", "no", "num",
]);

/** Empaque o presentación del proveedor: no nombran el producto. */
const PACKAGING = new Set([
  "caja", "cj", "cja", "cjs", "cjas", "bulto", "bto", "bultos", "paca", "pacas", "paq", "paquete", "pqt", "pqte",
  "bolsa", "bls", "bol", "bot", "botella", "btl", "bt", "frasco", "fco", "frascos", "garrafa", "garrafon",
  "galon", "lata", "latas", "display", "dsp", "sixpack", "six", "pack", "pk", "tarro", "tarros", "bandeja", "bja",
  "docena", "doc", "sobre", "sobres", "sachet", "und", "un", "unid", "unids", "unidad", "unidades", "uds", "ud",
  "pet", "vidrio", "envase", "empaque", "pote", "balde", "cuñete", "cunete", "canasta", "estuche", "tubo",
]);

/** Unidades: a qué dimensión pertenecen y cuánto vale una en la base. */
const UNITS: Record<string, { dim: string; factor: number; label: string }> = {
  ml: { dim: "volume", factor: 1, label: "ml" }, mls: { dim: "volume", factor: 1, label: "ml" },
  cc: { dim: "volume", factor: 1, label: "ml" }, cm3: { dim: "volume", factor: 1, label: "ml" },
  l: { dim: "volume", factor: 1000, label: "l" }, lt: { dim: "volume", factor: 1000, label: "l" },
  lts: { dim: "volume", factor: 1000, label: "l" }, ltr: { dim: "volume", factor: 1000, label: "l" },
  litro: { dim: "volume", factor: 1000, label: "l" }, litros: { dim: "volume", factor: 1000, label: "l" },
  galon: { dim: "volume", factor: 3785, label: "gal" }, galones: { dim: "volume", factor: 3785, label: "gal" },
  gal: { dim: "volume", factor: 3785, label: "gal" },
  oz: { dim: "oz", factor: 1, label: "oz" }, onz: { dim: "oz", factor: 1, label: "oz" }, onzas: { dim: "oz", factor: 1, label: "oz" },
  mg: { dim: "mass", factor: 0.001, label: "mg" },
  g: { dim: "mass", factor: 1, label: "g" }, gr: { dim: "mass", factor: 1, label: "g" }, grs: { dim: "mass", factor: 1, label: "g" },
  grm: { dim: "mass", factor: 1, label: "g" }, gramo: { dim: "mass", factor: 1, label: "g" }, gramos: { dim: "mass", factor: 1, label: "g" },
  kg: { dim: "mass", factor: 1000, label: "kg" }, kgs: { dim: "mass", factor: 1000, label: "kg" }, k: { dim: "mass", factor: 1000, label: "kg" },
  kilo: { dim: "mass", factor: 1000, label: "kg" }, kilos: { dim: "mass", factor: 1000, label: "kg" },
  arroba: { dim: "mass", factor: 12500, label: "@" }, arrobas: { dim: "mass", factor: 12500, label: "@" },
  lb: { dim: "mass", factor: 500, label: "lb" }, lbs: { dim: "mass", factor: 500, label: "lb" },
  libra: { dim: "mass", factor: 500, label: "lb" }, libras: { dim: "mass", factor: 500, label: "lb" },
  u: { dim: "count", factor: 1, label: "u" }, un: { dim: "count", factor: 1, label: "u" }, und: { dim: "count", factor: 1, label: "u" },
  unds: { dim: "count", factor: 1, label: "u" }, unid: { dim: "count", factor: 1, label: "u" }, unids: { dim: "count", factor: 1, label: "u" },
  unidad: { dim: "count", factor: 1, label: "u" }, unidades: { dim: "count", factor: 1, label: "u" },
  uds: { dim: "count", factor: 1, label: "u" }, ud: { dim: "count", factor: 1, label: "u" },
  pza: { dim: "count", factor: 1, label: "u" }, pzas: { dim: "count", factor: 1, label: "u" },
  pieza: { dim: "count", factor: 1, label: "u" }, piezas: { dim: "count", factor: 1, label: "u" },
  ano: { dim: "age", factor: 1, label: "años" }, anos: { dim: "age", factor: 1, label: "años" },
  anios: { dim: "age", factor: 1, label: "años" }, anio: { dim: "age", factor: 1, label: "años" },
  pct: { dim: "percent", factor: 1, label: "%" },
  cm: { dim: "length", factor: 10, label: "cm" }, mm: { dim: "length", factor: 1, label: "mm" },
  mts: { dim: "length", factor: 1000, label: "m" }, mt: { dim: "length", factor: 1000, label: "m" },
  m: { dim: "length", factor: 1000, label: "m" }, metros: { dim: "length", factor: 1000, label: "m" },
};

/**
 * Calificativos excluyentes entre sí: si el catálogo dice uno y el texto
 * otro del mismo grupo, son productos distintos («posible variante»).
 * Se comparan por raíz (sin plural ni género).
 */
const VARIANT_GROUPS: string[][] = [
  ["entera", "entero", "deslactosada", "deslactosado", "descremada", "descremado", "semidescremada", "semidescremado", "light", "slim", "deslact"],
  ["rojo", "roja", "verde", "amarillo", "amarilla", "blanco", "blanca", "negro", "negra", "morado", "morada", "rosado", "rosada", "azul", "tinto", "dorado", "dorada", "integral"],
  ["crudo", "cruda", "cocido", "cocida", "precocido", "precocida", "frito", "frita", "asado", "asada", "ahumado", "ahumada", "apanado", "apanada", "marinado", "marinada", "horneado", "horneada"],
  ["fresco", "fresca", "congelado", "congelada", "refrigerado", "refrigerada", "seco", "seca", "deshidratado", "deshidratada", "enlatado", "enlatada"],
  ["grande", "mediano", "mediana", "pequeno", "pequena", "mini", "jumbo", "aa", "aaa", "extra"],
  ["dulce", "salado", "salada", "picante", "agridulce"],
  ["molido", "molida", "grano", "instantaneo", "instantanea", "soluble", "entero_grano"],
  ["light", "zero", "diet", "original", "regular"],
  ["fresa", "mora", "naranja", "mango", "maracuya", "lulo", "guanabana", "durazno", "pina", "limon", "mandarina", "uva", "manzana", "pera", "coco", "vainilla", "chocolate", "arequipe", "cafe", "frutos", "tamarindo", "guayaba", "banano", "kiwi", "cereza"],
  ["pechuga", "muslo", "contramuslo", "ala", "alas", "pernil", "perniles", "entero_pollo", "menudencia", "higado", "molleja"],
];

/** Abreviaturas frecuentes en facturas colombianas → palabra completa. */
const ABBREVIATIONS: Record<string, string> = {
  qso: "queso", qs: "queso", ques: "queso", mozz: "mozzarella", mozza: "mozzarella", mzla: "mozzarella", mozar: "mozzarella",
  parm: "parmesano", parmes: "parmesano", pech: "pechuga", pechug: "pechuga", lech: "leche", desl: "deslactosada",
  deslac: "deslactosada", deslact: "deslactosada", descr: "descremada", descrem: "descremada",
  ent: "entera", mant: "mantequilla", mantq: "mantequilla", mantqll: "mantequilla", mayo: "mayonesa", mayon: "mayonesa",
  salch: "salchicha", jam: "jamon", toc: "tocineta", tocin: "tocineta", chor: "chorizo", hna: "harina", har: "harina",
  azuc: "azucar", azu: "azucar", acte: "aceite", acei: "aceite", vinag: "vinagre", arr: "arroz", tom: "tomate",
  ceb: "cebolla", pim: "pimenton", pimen: "pimenton", zanah: "zanahoria", zana: "zanahoria", aguac: "aguacate",
  champ: "champinon", champi: "champinon", cerv: "cerveza", cerve: "cerveza", agte: "aguardiente", aguard: "aguardiente",
  desech: "desechable", desch: "desechable", servill: "servilleta", tened: "tenedor",
  deterg: "detergente", detg: "detergente", desinf: "desinfectante", blanq: "blanqueador", jab: "jabon",
  limp: "limpiador", plast: "plastico", alum: "aluminio", carn: "carne", salm: "salmon", camar: "camaron",
  frij: "frijol", galle: "galleta", choc: "chocolate", chocol: "chocolate", vain: "vainilla", gaseos: "gaseosa",
  refr: "refresco", whis: "whisky", whisk: "whisky", ginebr: "ginebra", gin: "ginebra", crem: "crema",
  cdo: "cerdo", crdo: "cerdo", pllo: "pollo", hvo: "huevo", hvos: "huevo",
};

/** Marcas de subreceta / preparación propia: nunca se compran a un proveedor. */
const SUBRECIPE = new Set(["sub", "subreceta", "subrecetas", "prep", "preparacion", "preparado", "mise", "base_receta"]);

/* ─────────────────────────── Análisis ─────────────────────────── */

type Token = { raw: string; norm: string; stem: string; phon: string; abbr?: boolean };
type Measure = { dim: string; base: number; text: string; pack: boolean; raw: number };

export type ParsedName = {
  tokens: Token[];
  measures: Measure[];
  /** Números sueltos cortos (≤ 4 cifras, sin unidad): identifican variantes. */
  numbers: string[];
  /** Todos los números escritos, para cruzar «750» con «750 ml». */
  allNumbers: Set<string>;
  subrecipe: boolean;
  /** Palabras negadas: «sin sal» → "sal". */
  without: string[];
  /** Palabras del núcleo en su forma original, para el nombre limpio. */
  cleanWords: string[];
};

function baseFold(s: string): string {
  return s
    .normalize("NFKC")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "");
}

/** Plural y género fuera: «limones» → «limon», «rojas» → «roj». */
export function stemWord(word: string): string {
  let w = word;
  if (w.length > 4 && w.endsWith("ces")) w = w.slice(0, -3) + "z";
  else if (w.length > 4 && w.endsWith("es") && /[lnrdjy]es$/.test(w)) w = w.slice(0, -2);
  else if (w.length > 3 && w.endsWith("s") && !w.endsWith("ss")) w = w.slice(0, -1);
  if (w.length >= 4 && /[aoe]$/.test(w)) w = w.slice(0, -1);
  return w;
}

/** Clave fonética simple del español: b/v, s/z/c, ll/y, h muda, letras dobles. */
function phonetic(word: string): string {
  return word
    .replace(/h/g, (m, i, s) => (i > 0 && s[i - 1] === "c" ? m : ""))
    .replace(/qu/g, "k")
    .replace(/c([ei])/g, "s$1")
    .replace(/c/g, "k")
    .replace(/z/g, "s")
    .replace(/v/g, "b")
    .replace(/ll/g, "y")
    .replace(/w/g, "u")
    .replace(/(.)\1+/g, "$1");
}

function token(raw: string, norm: string): Token {
  const stem = stemWord(norm);
  return { raw, norm, stem, phon: phonetic(stem) };
}

function formatNumber(n: number): string {
  return Number.isInteger(n) ? String(n) : String(Math.round(n * 1000) / 1000);
}

/** Separa núcleo, medidas, números, empaque y códigos de un nombre o descripción. */
export function parseItemName(text: string): ParsedName {
  // Conservar la forma original de cada palabra para el nombre limpio.
  let s = baseFold(text)
    .replace(/(\d)\s*%/g, "$1 pct ")
    // «S/SAL» = sin sal; «1/2 L» = medio litro (solo fracciones pequeñas:
    // «16/20» es un calibre de camarón, no una fracción).
    .replace(/\bs\s*\/\s*(?=[a-z])/g, " sin ")
    .replace(/(\d+)\s*\/\s*(\d+)/g, (_, a: string, b: string) => {
      const value = Number(a) / Number(b);
      return Number(b) > 0 && Number(b) <= 8 && Number(a) < Number(b) ? ` ${formatNumber(value)} ` : ` ${a} ${b} `;
    })
    .replace(/(\d),(\d)/g, "$1.$2")
    .replace(/(\d)([a-z])/g, "$1 $2")
    .replace(/([a-z])(\d)/g, "$1 $2")
    .replace(/[^a-z0-9.ñ]+/g, " ")
    .replace(/(^|[^\d])\.|\.(?!\d)/g, "$1 ")
    .replace(/\s+/g, " ")
    .trim();
  s = s.replace(/ñ/g, "n");
  const words = s ? s.split(" ") : [];
  const originalWords = text
    .normalize("NFKC")
    .replace(/(\d)([A-Za-zÀ-ÿ])/g, "$1 $2")
    .replace(/([A-Za-zÀ-ÿ])(\d)/g, "$1 $2")
    .split(/[^0-9A-Za-zÀ-ÿñÑ.]+/)
    .filter(Boolean);
  const originalOf = new Map<string, string>();
  for (const w of originalWords) {
    const key = baseFold(w).replace(/ñ/g, "n").replace(/\./g, "");
    if (key && !originalOf.has(key)) originalOf.set(key, w);
  }

  const tokens: Token[] = [];
  const measures: Measure[] = [];
  const numbers: string[] = [];
  const allNumbers = new Set<string>();
  const without: string[] = [];
  const cleanWords: string[] = [];
  let subrecipe = false;
  let negateNext = false;
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (/^\d+(?:\.\d+)?$/.test(w)) {
      const value = Number(w);
      allNumbers.add(formatNumber(value));
      const next = words[i + 1];
      const unit = next ? UNITS[next] : undefined;
      const pack = i > 0 && (words[i - 1] === "x" || words[i - 1] === "por");
      if (unit) {
        const measure = { dim: unit.dim, base: value * unit.factor, text: `${formatNumber(value)} ${unit.label}`, pack, raw: value };
        measures.push(measure);
        if (!pack && unit.dim !== "count") cleanWords.push(measure.text);
        i++;
        continue;
      }
      if (pack) {
        measures.push({ dim: "count", base: value, text: `x ${formatNumber(value)}`, pack: true, raw: value });
        continue;
      }
      // Cinco cifras o más: código del proveedor, no nombra el producto.
      if (w.replace(".", "").length <= 4) {
        const n = formatNumber(value);
        numbers.push(n);
        cleanWords.push(w);
      }
      continue;
    }
    if (w.length < 2) {
      negateNext = false;
      continue;
    }
    if (w === "sin") {
      negateNext = true;
      continue;
    }
    if (STOPWORDS.has(w)) continue;
    if (SUBRECIPE.has(w)) {
      subrecipe = true;
      continue;
    }
    if (PACKAGING.has(w)) continue;
    if (UNITS[w]) continue;
    if (negateNext) {
      without.push(stemWord(w));
      negateNext = false;
      cleanWords.push(`sin ${originalOf.get(w) ?? w}`);
      continue;
    }
    // Abreviaturas: se comparan como la palabra completa.
    const expanded = ABBREVIATIONS[w];
    tokens.push(expanded && expanded !== w ? { ...token(w, expanded), raw: w, abbr: true } : token(w, w));
    cleanWords.push(expanded ?? originalOf.get(w) ?? w);
  }
  return { tokens, measures, numbers, allNumbers, subrecipe, without, cleanWords };
}

/** Nombre limpio para un insumo nuevo: núcleo + medida, sin empaque ni códigos. */
export function cleanIngredientName(text: string): string {
  const parsed = parseItemName(text);
  const words = parsed.cleanWords.length ? parsed.cleanWords : [text.trim()];
  const joined = words.join(" ").replace(/\s+/g, " ").trim().slice(0, 120);
  if (!joined) return text.trim().slice(0, 120);
  const lower = joined.toLocaleLowerCase("es");
  return lower.charAt(0).toLocaleUpperCase("es") + lower.slice(1);
}

/* ─────────────────────────── Comparación ─────────────────────────── */

function damerau(a: string, b: string, max: number): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  const d: number[][] = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    let rowMin = Infinity;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
      }
      rowMin = Math.min(rowMin, d[i][j]);
    }
    if (rowMin > max) return max + 1;
  }
  return d[a.length][b.length];
}

const VOWELS = /[aeiou]/g;

/**
 * ¿`short` abrevia a `long`? Prefijo de 3+ letras, o las consonantes en
 * orden con la misma inicial («qso» → «queso», «mzla» → «mozzarella»).
 */
function abbreviates(short: string, long: string): boolean {
  if (short.length < 3 || short.length >= long.length || short[0] !== long[0]) return false;
  if (long.startsWith(short)) return short.length >= 4 || short.length / long.length >= 0.5;
  if ((short.match(VOWELS)?.length ?? 0) > 1) return false;
  let j = 0;
  for (const ch of long) if (ch === short[j]) j++;
  return j === short.length && short.length >= 3;
}

type Level = 1 | 0.9 | 0.85 | 0.75 | 0;

function tokenLevel(a: Token, b: Token): Level {
  // Una abreviatura del diccionario es casi segura, pero nunca «la misma palabra».
  if (a.stem === b.stem || a.norm === b.norm) return a.abbr || b.abbr ? 0.85 : 1;
  if (a.phon === b.phon && a.phon.length >= 3) return 0.9;
  const shortest = Math.min(a.stem.length, b.stem.length);
  // Erratas: una letra en palabras de 6+, dos en las de 9+, misma inicial
  // («cilindro» no es «cilantro», «arroba» no es «arroz»).
  if (shortest >= 6 && a.stem[0] === b.stem[0]) {
    const max = shortest >= 9 ? 2 : 1;
    if (damerau(a.stem, b.stem, max) <= max) return 0.9;
    if (Math.min(a.phon.length, b.phon.length) >= 6 && damerau(a.phon, b.phon, max) <= max) return 0.9;
  }
  if (abbreviates(a.raw, b.norm) || abbreviates(b.raw, a.norm)) return 0.75;
  return 0;
}

/** Una palabra pegada o partida: «cocacola» = «coca cola». */
function mergeSplit(left: Token[], right: Token[]): Token[] {
  const words = new Set(right.map((t) => t.norm));
  const out: Token[] = [];
  for (let i = 0; i < left.length; i++) {
    const next = left[i + 1];
    if (next && words.has(left[i].norm + next.norm)) {
      const joined = left[i].norm + next.norm;
      out.push(token(left[i].raw + next.raw, joined));
      i++;
    } else out.push(left[i]);
  }
  return out;
}

type Prepared = {
  item: CatalogIngredient;
  parsed: ParsedName;
  /** Nombres alternativos (alias del proveedor) ya analizados. */
  aliases: ParsedName[];
};

export type PreparedCatalog = {
  items: Prepared[];
  /** Frecuencia de cada raíz en el catálogo (para pesar palabras comunes menos). */
  df: Map<string, number>;
};

/** Analiza el catálogo una vez (se reutiliza para todas las líneas de la factura). */
export function prepareCatalog(items: CatalogIngredient[]): PreparedCatalog {
  const df = new Map<string, number>();
  const prepared = items.map((item) => {
    const parsed = parseItemName(item.name);
    for (const stem of new Set(parsed.tokens.map((t) => t.stem))) df.set(stem, (df.get(stem) ?? 0) + 1);
    return { item, parsed, aliases: [] };
  });
  return { items: prepared, df };
}

function weight(df: Map<string, number>, t: Token): number {
  const n = df.get(t.stem) ?? 0;
  return n <= 1 ? 1 : 1 / (1 + Math.log(n));
}

/** Raíz de un calificativo, sin plural ni género («rojas» = «rojo»; «AAA» ≠ «AA»). */
function variantKey(word: string): string {
  return stemWord(word);
}

const VARIANT_INDEX = new Map<string, number>();
VARIANT_GROUPS.forEach((group, index) => {
  for (const word of group) if (!VARIANT_INDEX.has(variantKey(word))) VARIANT_INDEX.set(variantKey(word), index);
});

type Comparison = {
  /** Medidas, números o variantes del catálogo que el texto confirma. */
  confirmed: number;
  score: number;
  sameCore: boolean;
  allCatalogExact: boolean;
  extraKnown: boolean;
  extraCount: number;
  catalogCount: number;
  reasons: CandidateReason[];
  conflicts: CandidateConflict[];
};

function compare(catalog: ParsedName, text: ParsedName, df: Map<string, number>): Comparison | null {
  if (catalog.tokens.length === 0 || text.tokens.length === 0) return null;
  // Variantes excluyentes (entera / deslactosada, roja / verde…): si los dos
  // lados dicen algo de ese grupo y no es lo mismo, es una diferencia que se
  // marca aparte y no cuenta para el parecido del núcleo («Queso azul» y
  // «QUESO BLANCO» tienen el mismo núcleo y son productos distintos).
  const groupsOf = (tokens: Token[]) => {
    const map = new Map<number, Token[]>();
    for (const t of tokens) {
      const g = VARIANT_INDEX.get(variantKey(t.norm));
      if (g !== undefined) map.set(g, [...(map.get(g) ?? []), t]);
    }
    return map;
  };
  const cGroups = groupsOf(catalog.tokens);
  const tGroups = groupsOf(text.tokens);
  const variantConflicts: CandidateConflict[] = [];
  const differing = new Set<number>();
  let confirmed = 0;
  for (const [g, cs] of cGroups) {
    const ts = tGroups.get(g);
    if (!ts) continue;
    const a = new Set(cs.map((t) => variantKey(t.norm)));
    const b = new Set(ts.map((t) => variantKey(t.norm)));
    if (a.size === b.size && [...a].every((k) => b.has(k))) {
      confirmed++;
      continue;
    }
    differing.add(g);
    const onlyC = cs.find((t) => !b.has(variantKey(t.norm))) ?? cs[0];
    const onlyT = ts.find((t) => !a.has(variantKey(t.norm))) ?? ts[0];
    variantConflicts.push({ kind: "variant", catalog: onlyC.raw, text: onlyT.raw });
  }
  const core = (tokens: Token[]) => tokens.filter((t) => !differing.has(VARIANT_INDEX.get(variantKey(t.norm)) ?? -1));
  const cBase = core(catalog.tokens);
  const tBase = core(text.tokens);
  if (cBase.length === 0 || tBase.length === 0) return null;
  const cTokens = mergeSplit(cBase, tBase);
  const tTokens = mergeSplit(tBase, cTokens);
  const used = new Set<number>();
  let recallNum = 0;
  let recallDen = 0;
  let allCatalogExact = true;
  let typo = false;
  let abbr = false;
  const missing: Token[] = [];
  for (const c of cTokens) {
    const w = weight(df, c);
    recallDen += w;
    let best = 0 as Level;
    let bestIndex = -1;
    tTokens.forEach((t, index) => {
      if (used.has(index)) return;
      const level = tokenLevel(c, t);
      if (level > best) {
        best = level;
        bestIndex = index;
      }
    });
    if (bestIndex >= 0) used.add(bestIndex);
    if (best < 1) allCatalogExact = false;
    if (best === 0.9) typo = true;
    if (best === 0.75 || best === 0.85) abbr = true;
    if (best === 0) missing.push(c);
    recallNum += w * best;
  }
  const extras = tTokens.filter((_, index) => !used.has(index));
  const known = (t: Token) => df.has(t.stem);
  let precisionNum = 0;
  let precisionDen = 0;
  tTokens.forEach((t, index) => {
    const w = known(t) ? weight(df, t) : 0.35;
    precisionDen += w;
    if (used.has(index)) precisionNum += w;
  });
  const recall = recallDen ? recallNum / recallDen : 0;
  const precision = precisionDen ? precisionNum / precisionDen : 0;
  if (recall === 0) return null;
  let score = 0.7 * recall + 0.3 * precision;
  // Una palabra del catálogo falta y el texto trae otra en su lugar:
  // «Tomate de árbol» frente a «TOMATE CHONTO» es otro producto.
  if (missing.length && extras.length) score *= 0.85;

  const conflicts: CandidateConflict[] = [];
  // Medidas: misma dimensión con valores distintos.
  const dims = new Set(catalog.measures.map((m) => m.dim));
  for (const dim of dims) {
    const mine = catalog.measures.filter((m) => m.dim === dim);
    const theirs = text.measures.filter((m) => m.dim === dim);
    if (!theirs.length) continue;
    const overlap = mine.some((m) => theirs.some((t) => Math.abs(t.base - m.base) < 1e-6));
    if (overlap) confirmed++;
    if (!overlap) conflicts.push({ kind: "measure", catalog: mine[0].text, text: theirs[0].text });
  }
  // Números sueltos del catálogo (082, «Ron 3»): deben estar en el texto.
  for (const n of catalog.numbers) {
    if (text.allNumbers.has(n)) {
      confirmed++;
      continue;
    }
    const other = text.numbers.find((x) => !catalog.allNumbers.has(x));
    if (other !== undefined) conflicts.push({ kind: "number", catalog: n, text: other });
  }
  conflicts.push(...variantConflicts);
  if (catalog.subrecipe !== text.subrecipe) conflicts.push({ kind: "subrecipe" });
  // «Sin sal» frente a «sal» / «con sal»: el catálogo lo exige, o el texto
  // lo niega y el catálogo lo nombra.
  for (const w of catalog.without) {
    if (!text.without.includes(w)) conflicts.push({ kind: "without", word: w });
  }
  for (const w of text.without) {
    if (!catalog.without.includes(w) && catalog.tokens.some((t) => t.stem === w)) {
      conflicts.push({ kind: "without", word: w });
    }
  }

  const extraKnown = extras.some(known);
  const sameCore = allCatalogExact && extras.length === 0 && conflicts.length === 0;
  const reasons: CandidateReason[] = [];
  if (sameCore) reasons.push(baseFold(catalog.cleanWords.join(" ")) === baseFold(text.cleanWords.join(" ")) ? "same_name" : "same_core");
  if (typo) reasons.push("spelling");
  if (abbr) reasons.push("abbreviation");
  if (extras.length) reasons.push("extra_words");
  if (missing.length) reasons.push("missing_words");
  return {
    confirmed,
    score: Math.min(1, score),
    sameCore,
    allCatalogExact,
    extraKnown,
    extraCount: extras.length,
    catalogCount: cTokens.length,
    reasons,
    conflicts,
  };
}

/**
 * Los insumos más parecidos a `text`, con la regla de emparejamiento
 * automático (conservadora). `catalog` puede venir ya preparado.
 */
export function findIngredientCandidates(
  text: string,
  catalog: PreparedCatalog | CatalogIngredient[],
  options: { supplier?: SupplierSignals; limit?: number; exclude?: Iterable<string> } = {},
): CandidateSearch {
  const prepared = Array.isArray(catalog) ? prepareCatalog(catalog) : catalog;
  const parsed = parseItemName(text);
  const cleanName = cleanIngredientName(text);
  const exclude = new Set(options.exclude ?? []);
  const supplierItems = new Set(options.supplier?.ingredientIds ?? []);
  const aliasTexts = new Map<string, ParsedName[]>();
  for (const alias of options.supplier?.aliases ?? []) {
    aliasTexts.set(alias.ingredientId, [...(aliasTexts.get(alias.ingredientId) ?? []), parseItemName(alias.text)]);
  }

  const found: (IngredientCandidate & {
    allCatalogExact: boolean; extraKnown: boolean; extraCount: number; catalogCount: number; confirmed: number;
  })[] = [];
  for (const entry of prepared.items) {
    const { item } = entry;
    if (exclude.has(item.id)) continue;
    let best = compare(entry.parsed, parsed, prepared.df);
    let viaAlias = false;
    for (const aliasParsed of aliasTexts.get(item.id) ?? []) {
      const viaText = compare(aliasParsed, parsed, prepared.df);
      if (viaText && (!best || viaText.score > best.score)) {
        // Un texto del proveedor parecido es una pista, nunca una coincidencia
        // segura: su núcleo no es el nombre del insumo.
        best = { ...viaText, sameCore: false, allCatalogExact: false };
        viaAlias = true;
      }
    }
    if (!best) continue;
    let score = best.score;
    const reasons = [...best.reasons];
    if (viaAlias) reasons.push("supplier_alias");
    if (supplierItems.has(item.id) || viaAlias) {
      if (!viaAlias) reasons.push("supplier_history");
      score = Math.min(1, score + 0.05);
    }
    if (score < CANDIDATE_MIN_SCORE) continue;
    found.push({
      id: item.id,
      name: item.name,
      measureKind: item.measureKind,
      active: item.active !== false,
      score: Math.round(score * 1000) / 1000,
      strong: score >= STRONG_SCORE,
      sameCore: best.sameCore,
      reasons,
      conflicts: best.conflicts,
      allCatalogExact: best.allCatalogExact,
      extraKnown: best.extraKnown,
      extraCount: best.extraCount,
      catalogCount: best.catalogCount,
      confirmed: best.confirmed,
    });
  }
  found.sort((a, b) =>
    Number(b.sameCore) - Number(a.sameCore)
    || Number(a.conflicts.length > 0) - Number(b.conflicts.length > 0)
    || b.score - a.score
    || Number(b.active) - Number(a.active)
    || a.name.localeCompare(b.name, "es"));

  const top = found[0];
  let auto: IngredientCandidate | null = null;
  if (top && top.active && top.conflicts.length === 0 && top.allCatalogExact) {
    // Palabras de más en la factura: solo si son ruido (marca, presentación)
    // que el catálogo no usa en ningún insumo, y el nombre del catálogo tiene
    // al menos dos palabras («Naranja» no es «JUGO DE NARANJA»).
    const extrasOk = top.extraCount === 0 || (!top.extraKnown && top.catalogCount >= 2);
    const rivals = found.filter((c) => c !== top && c.conflicts.length === 0 && c.score >= RIVAL_SCORE);
    // El catálogo distingue tamaños o variantes de este producto («Papel
    // aluminio 30 cm»): el genérico solo se empareja solo si confirma la medida
    // o la variante que trae la factura.
    const siblings = found.filter((c) => c !== top && c.conflicts.length > 0 && c.allCatalogExact && c.score >= RIVAL_SCORE);
    if (extrasOk && rivals.length === 0 && (siblings.length === 0 || top.confirmed > 0)) auto = strip(top);
  }
  return {
    cleanName,
    candidates: found.slice(0, options.limit ?? MAX_CANDIDATES).map(strip),
    auto,
  };
}

function strip(c: IngredientCandidate & Record<string, unknown>): IngredientCandidate {
  return {
    id: c.id, name: c.name, measureKind: c.measureKind, active: c.active, score: c.score,
    strong: c.strong, sameCore: c.sameCore, reasons: c.reasons, conflicts: c.conflicts,
  };
}

/**
 * Candidatos fuertes que una creación debe haber confirmado explícitamente
 * («es un insumo nuevo»). La barrera del servidor y el aviso del navegador
 * usan exactamente esta regla.
 */
export function unacknowledgedStrongCandidates(
  texts: string[],
  catalog: PreparedCatalog | CatalogIngredient[],
  acknowledged: Iterable<string> = [],
): IngredientCandidate[] {
  const prepared = Array.isArray(catalog) ? prepareCatalog(catalog) : catalog;
  const ack = new Set(acknowledged);
  const byId = new Map<string, IngredientCandidate>();
  for (const text of texts) {
    if (!text.trim()) continue;
    for (const c of findIngredientCandidates(text, prepared).candidates) {
      if (!c.strong || ack.has(c.id)) continue;
      const previous = byId.get(c.id);
      if (!previous || previous.score < c.score) byId.set(c.id, c);
    }
  }
  return [...byId.values()].sort((a, b) => b.score - a.score);
}
