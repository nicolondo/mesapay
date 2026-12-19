// Buscador de insumos parecidos — LÓGICA PURA y determinista (sin DB ni IA),
// la usan el servidor (emparejar facturas, barrera al crear insumos) y el
// navegador (aviso al escribir el nombre de un insumo nuevo).
//
// Regla de oro: un emparejamiento automático equivocado es tan grave como un
// duplicado. Por eso:
//   - AUTOMÁTICO solo con EL MISMO NOMBRE LITERAL: se igualan mayúsculas,
//     tildes, puntuación, espacios («750ML» = «750 ml») y coma decimal; se
//     ignoran solo los artículos y «de» (de/del/la/el/los/las). Nada se
//     interpreta: ni plurales («Papas» ≠ «Papa»), ni unidades («1 L» ≠
//     «1000 ml»), ni fracciones, ni abreviaturas («bot», «a» = años), ni
//     erratas. Eso puede ser «parece el mismo», nunca automático. Y un único
//     insumo (activo) con ese nombre.
//   - Cualquier número o medida distinto o presente en un solo lado, una
//     palabra de presentación (media, botella, lata…) o una palabra de
//     contenido de más o de menos es una «posible variante distinta».
//   - Solo se ignora el RUIDO DEMOSTRABLE, una lista corta y explícita:
//     empaque del proveedor («CJ X 325U», «X 12 UN»), códigos de 5+ cifras,
//     unidades sueltas («x kg») y marcas de referencia («ref», «cod»).
//   - Cada palabra pesa según lo rara que es en el catálogo del comercio:
//     coincidir solo en palabras comunes («salsa», «agua», «licor») no da un
//     candidato fuerte.

export type CandidateMeasureKind = "mass" | "volume" | "count";

export type CatalogIngredient = {
  id: string;
  name: string;
  measureKind: CandidateMeasureKind;
  /** false = archivado: es candidato, pero marcado (y nunca automático). */
  active?: boolean;
  formerNames?: string[];
};

/** Señales del proveedor de la factura (opcionales). */
export type SupplierSignals = {
  /** Insumos que este proveedor ya vende (lista de precios). */
  ingredientIds?: Iterable<string>;
  /** Otros textos de factura de este proveedor ya asociados a un insumo. */
  aliases?: { text: string; ingredientId: string }[];
};

/** Por qué se parece (las diferencias van en `conflicts`). */
export type CandidateReason =
  | "same_name"
  | "plural"
  | "same_kind"
  | "same_words"
  | "spelling"
  | "abbreviation"
  | "supplier_history"
  | "supplier_alias";

/**
 * Diferencias que lo convierten en «posible variante distinta». `text` es lo
 * que dice la factura (o el nombre nuevo); `catalog`, el insumo existente.
 */
export type CandidateConflict =
  | { kind: "extra_text"; words: string[] }
  | { kind: "extra_catalog"; words: string[] }
  | { kind: "measure"; catalog: string; text: string }
  | { kind: "number"; catalog: string; text: string }
  | { kind: "presentation"; catalog: string; text: string }
  | { kind: "subrecipe" };

export type IngredientCandidate = {
  id: string;
  name: string;
  measureKind: CandidateMeasureKind;
  active: boolean;
  /** 0–1: cuánto se cubren los dos nombres (palabras pesadas por rareza). */
  score: number;
  /** Fuerte: la barrera del servidor exige confirmar «es nuevo». */
  strong: boolean;
  /** Mismo nombre normalizado, palabra por palabra. */
  sameCore: boolean;
  /** Fuerte y sin ninguna diferencia: «parece el mismo». */
  looksSame: boolean;
  reasons: CandidateReason[];
  conflicts: CandidateConflict[];
};

export type CandidateSearch = {
  /** Nombre limpio para un insumo nuevo (sin empaque del proveedor ni códigos). */
  cleanName: string;
  candidates: IngredientCandidate[];
  /** Emparejamiento automático (mismo nombre normalizado, único), o null. */
  auto: IngredientCandidate | null;
};

/**
 * Candidatos por línea: los mismos que ve la IA y la pantalla (que enseña los
 * primeros `VISIBLE_CANDIDATES` y el resto tras «Ver más»).
 */
export const MAX_CANDIDATES = 8;
export const VISIBLE_CANDIDATES = 5;
/** Máximo de «mismo tipo de producto» por línea. */
const MAX_SAME_KIND = 5;

/* ─────────────────────────── Vocabulario ─────────────────────────── */

/**
 * Artículos y preposiciones: al COMPARAR no nombran nada. «no» y «sin» no
 * están: niegan la palabra siguiente («no pasteurizada» ≠ «pasteurizada»).
 */
const STOPWORDS = new Set([
  "de", "del", "la", "las", "el", "los", "y", "e", "o", "u", "en", "con", "para", "al", "a", "por",
  "tipo", "nro", "num", "n",
]);

/**
 * Lo ÚNICO que se ignora en la llave del automático: artículos y «de», que
 * nunca distinguen dos productos («Crema de leche» = «Crema leche»).
 * Cualquier otra palabra cuenta: «x»/«por» (multiplican: «Huevo x 30» ≠
 * «Huevo 30»), «y», «en», «con», «no», «sin», «a»… Ante la duda, se pregunta.
 */
const IDENTITY_IGNORED = new Set(["de", "del", "la", "el", "los", "las"]);

/** Ruido demostrable: empaque y referencias del proveedor. Nunca una diferencia. */
const NOISE = new Set([
  "x", "cj", "cja", "cjs", "caja", "cajas", "paq", "pqt", "pqte", "paquete", "bulto", "bto", "und", "un", "unid", "unids",
  "unidad", "unidades", "uds", "ud", "ref", "refer", "referencia", "cod", "codigo", "sku", "plu", "item", "art",
  "kg", "kgs", "gr", "grs", "g", "lb", "lbs", "libra", "ml", "cc", "lt", "lts", "oz", "onz",
]);

/** Presentación (envase/tamaño): una diferencia, nunca ruido. */
const PRESENTATION: Record<string, string> = {
  media: "media", bot: "botella", botella: "botella", btl: "botella", garrafa: "garrafa", garrafon: "garrafa",
  litro: "litro", lata: "lata", latas: "lata", pet: "pet", vidrio: "vidrio", pack: "pack", sixpack: "pack",
  six: "pack", tetra: "tetra", tetrapak: "tetra", barril: "barril", shot: "shot", minibar: "minibar", mini: "mini",
  galon: "galon", galones: "galon", caneca: "caneca", bidon: "bidon",
};

type Unit = { dim: string; factor: number; label: string };
/** Unidades después de un número. */
const UNITS: Record<string, Unit> = {
  ml: { dim: "volume", factor: 1, label: "ml" }, mls: { dim: "volume", factor: 1, label: "ml" },
  cc: { dim: "volume", factor: 1, label: "ml" }, cl: { dim: "volume", factor: 10, label: "cl" },
  l: { dim: "volume", factor: 1000, label: "l" }, lt: { dim: "volume", factor: 1000, label: "l" },
  lts: { dim: "volume", factor: 1000, label: "l" }, ltr: { dim: "volume", factor: 1000, label: "l" },
  litro: { dim: "volume", factor: 1000, label: "l" }, litros: { dim: "volume", factor: 1000, label: "l" },
  gal: { dim: "volume", factor: 3785, label: "gal" }, galon: { dim: "volume", factor: 3785, label: "gal" },
  galones: { dim: "volume", factor: 3785, label: "gal" },
  oz: { dim: "oz", factor: 1, label: "oz" }, onz: { dim: "oz", factor: 1, label: "oz" }, onzas: { dim: "oz", factor: 1, label: "oz" },
  mg: { dim: "mass", factor: 0.001, label: "mg" }, g: { dim: "mass", factor: 1, label: "g" },
  gr: { dim: "mass", factor: 1, label: "g" }, grs: { dim: "mass", factor: 1, label: "g" },
  grm: { dim: "mass", factor: 1, label: "g" }, gramo: { dim: "mass", factor: 1, label: "g" }, gramos: { dim: "mass", factor: 1, label: "g" },
  kg: { dim: "mass", factor: 1000, label: "kg" }, kgs: { dim: "mass", factor: 1000, label: "kg" },
  kilo: { dim: "mass", factor: 1000, label: "kg" }, kilos: { dim: "mass", factor: 1000, label: "kg" },
  lb: { dim: "mass", factor: 500, label: "lb" }, lbs: { dim: "mass", factor: 500, label: "lb" },
  libra: { dim: "mass", factor: 500, label: "lb" }, libras: { dim: "mass", factor: 500, label: "lb" },
  arroba: { dim: "mass", factor: 12500, label: "@" }, arrobas: { dim: "mass", factor: 12500, label: "@" },
  a: { dim: "age", factor: 1, label: "años" }, ano: { dim: "age", factor: 1, label: "años" },
  anos: { dim: "age", factor: 1, label: "años" }, anios: { dim: "age", factor: 1, label: "años" },
  pct: { dim: "percent", factor: 1, label: "%" },
  cm: { dim: "length", factor: 10, label: "cm" }, mm: { dim: "length", factor: 1, label: "mm" },
  mt: { dim: "length", factor: 1000, label: "m" }, mts: { dim: "length", factor: 1000, label: "m" },
  metros: { dim: "length", factor: 1000, label: "m" },
};
/** Solo pegadas al número («12a»): separada, «30 A» es más probable un calibre. */
const GLUED_ONLY_UNITS = new Set(["a"]);
/** Unidades de conteo: tras un número son la cantidad del empaque (ruido). */
const COUNT_UNITS = new Set(["u", "un", "und", "unds", "unid", "unids", "unidades", "uds", "ud", "pz", "pza", "pzas"]);

/** Abreviaturas frecuentes en facturas colombianas → palabra completa. */
const ABBREVIATIONS: Record<string, string> = {
  qso: "queso", mozz: "mozzarella", mzla: "mozzarella", parm: "parmesano", pech: "pechuga",
  deslac: "deslactosada", deslact: "deslactosada", semid: "semidescremada", semidesc: "semidescremada",
  descrem: "descremada", mant: "mantequilla", mayo: "mayonesa", salch: "salchicha", toc: "tocineta",
  hna: "harina", azuc: "azucar", acte: "aceite", vinag: "vinagre", ceb: "cebolla", pimen: "pimenton",
  zanah: "zanahoria", aguac: "aguacate", champ: "champinon", cerv: "cerveza", agte: "aguardiente",
  aguard: "aguardiente", desech: "desechable", servill: "servilleta", tto: "tinto", cab: "cabernet",
  sauv: "sauvignon", sauvig: "sauvignon", chard: "chardonnay", gin: "ginebra", whis: "whisky",
  hvo: "huevo", pllo: "pollo", cdo: "cerdo", sta: "santa", tonic: "tonica",
};

/** Marcas de subreceta / preparación propia: nunca se compran a un proveedor. */
const SUBRECIPE = new Set(["sub", "subreceta", "subrecetas", "prep", "preparacion"]);

const PACK_PREFIX = /^(?:cj|cja|caja|paq|pqt|bto|dsp|display|x)/;

/* ─────────────────────────── Análisis ─────────────────────────── */

type TokKind = "word" | "code" | "num" | "measure" | "pres" | "pack";
type Tok = {
  kind: TokKind;
  /** Llave de comparación (sin acentos, plural simple, unidades equivalentes). */
  key: string;
  /** Como se escribió (para mensajes). */
  display: string;
  /** Palabra completa si venía abreviada (diccionario). */
  expanded?: string;
  dim?: string;
  raw?: number;
  /** Palabra tal cual (sin tildes, en minúsculas), para reconocer singular/plural. */
  word?: string;
};

export type ParsedName = {
  /** Las piezas que cuentan (sin ruido), en orden. */
  tokens: Tok[];
  /** Llave del nombre completo, para el emparejamiento automático. */
  identity: string;
  subrecipe: boolean;
  /** Palabras del nombre limpio, en su forma original. */
  cleanWords: string[];
};

function fold(s: string): string {
  return s.normalize("NFD").replace(/[̀-ͯ]/g, "");
}

/**
 * Plural simple para PUNTUAR parecidos (nunca para el automático):
 * «limones» → «limon», «papas» → «papa», «nueces» → «nuez». Nada de raíces:
 * no recorta singulares («bote» ≠ «bot», «pulpa» ≠ «pulpo»). Los plurales de
 * palabras en -e («carnes»/«carne») los iguala `isPluralPair`.
 */
export function stemWord(word: string): string {
  if (word.length > 4 && word.endsWith("ces")) return word.slice(0, -3) + "z";
  if (word.length > 4 && /[lnrdjs]es$/.test(word)) return word.slice(0, -2);
  if (word.length > 3 && /[aeiou]s$/.test(word)) return word.slice(0, -1);
  return word;
}

/**
 * Singular y plural regulares en español, escritos tal cual: vocal + «s»
 * («papa»/«papas»), consonante o vocal tónica + «es» («sal»/«sales»,
 * «ají»/«ajíes», «maní»/«maníes»; sin tildes son «i»/«u» finales) y «z» →
 * «ces» («nuez»/«nueces»).
 */
export function isPluralPair(a: string, b: string): boolean {
  if (a === b || !/^\p{L}+$/u.test(a) || !/^\p{L}+$/u.test(b)) return false;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  if (short.length < 2) return false;
  if (long === short + "s") return /[aeiou]$/.test(short);
  if (long === short + "es") return /[^aeoz]$/.test(short);
  return short.endsWith("z") && long === short.slice(0, -1) + "ces";
}

/** Caracteres que NFKC deja como otro signo: «½» → «1⁄2» (barra de fracción U+2044). */
function normalizeText(text: string): string {
  return text.normalize("NFKC").replace(/\u2044/g, "/");
}

function formatNumber(n: number): string {
  return Number.isInteger(n) ? String(n) : String(Math.round(n * 1000) / 1000);
}

function measureTok(value: number, unit: Unit): Tok {
  const label = `${formatNumber(value)} ${unit.label}`;
  return { kind: "measure", key: `${unit.dim}:${formatNumber(value * unit.factor)}`, display: label, dim: unit.dim, raw: value };
}

function packTok(value: number): Tok {
  return { kind: "pack", key: `pack:${formatNumber(value)}`, display: `x ${formatNumber(value)}`, raw: value };
}

/**
 * Llave LITERAL del nombre para el automático. Iguala solo lo que no cambia
 * la escritura: mayúsculas, acentos, puntuación, espacios (también entre una
 * cifra y sus letras: «750ML» = «750 ml», «J-1» = «J1») y coma decimal. Sin
 * plurales ni raíces; no convierte unidades ni interpreta abreviaturas o
 * fracciones; solo ignora IDENTITY_IGNORED.
 */
export function literalIdentity(text: string): string {
  const prepared = fold(normalizeText(text).toLowerCase()).replace(/ñ/g, "n")
    .replace(/(?<=\p{L})\.(?=\p{L})/gu, "")
    .replace(/(\d),(\d)/g, "$1.$2")
    .replace(/(\d+)\s*\/\s*(\d+)/g, "$1/$2")
    .replace(/%/g, " pct ");
  return prepared.split(/[^\p{L}\p{N}./]+/u)
    .map((t) => t.replace(/^[./]+|[./]+$/g, "").replace(/(?<!\d)[./]|[./](?!\d)/g, " "))
    .flatMap((t) => t.replace(/(\d)(?=\p{L})|(\p{L})(?=\d)/gu, "$1$2 ").split(" "))
    .filter((t) => t && !IDENTITY_IGNORED.has(t))
    .join(" ");
}

/** Separa en piezas comparables; el ruido demostrable desaparece. */
export function parseItemName(text: string): ParsedName {
  // Se conserva la escritura original (mayúsculas) para el nombre limpio;
  // las llaves se comparan en minúsculas.
  const prepared = normalizeText(text)
    // «S.PELLEGRINO» = San Pellegrino; «S/SAL» = sin sal; «B.B.Q.» = bbq.
    .replace(/(^|[^\p{L}])s\.\s*(?=\p{L}{3,})/giu, "$1san ")
    .replace(/(^|[^\p{L}])s\s*\/\s*(?=\p{L})/giu, "$1sin ")
    .replace(/(^|[^\p{L}])((?:\p{L}\.){2,}\p{L}?)\.?/gu, (_m, pre: string, acr: string) => `${pre}${acr.replace(/\./g, "")}`)
    // «J-1» = «J1» (código del producto).
    .replace(/(^|[^\p{L}])(\p{L})-(\d+)/gu, "$1$2$3")
    .replace(/(\d),(\d)/g, "$1.$2")
    .replace(/(\d)\s*%/g, "$1 pct")
    .replace(/(\d+)\s*\/\s*(\d+)/g, (_m, a: string, b: string) => {
      const value = Number(a) / Number(b);
      // ½, ¼, ¾…: una medida. «1/10» queda como está (un código, no «1 10»).
      return Number(b) > 0 && Number(b) <= 8 && Number(a) < Number(b) ? ` ${formatNumber(value)} ` : ` ${a}/${b} `;
    })
    .replace(/(?<!\d)\/|\/(?!\d)/g, " ");
  const raw = prepared.split(/[^\p{L}\p{N}./]+/u)
    .map((t) => t.replace(/^\.+|\.+$/g, "").replace(/(?<!\d)\.|\.(?!\d)/g, ""))
    .filter(Boolean);

  const tokens: Tok[] = [];
  const cleanWords: string[] = [];
  let subrecipe = false;
  let negate: "" | "sin" | "no" = "";
  const push = (tok: Tok, clean: string) => {
    tokens.push(tok);
    cleanWords.push(clean);
  };
  for (let i = 0; i < raw.length; i++) {
    const original = raw[i];
    const f = fold(original).toLowerCase().replace(/ñ/g, "n");
    const prev = i > 0 ? fold(raw[i - 1]).toLowerCase() : "";
    const next = raw[i + 1] ? fold(raw[i + 1]).toLowerCase() : "";
    // Número suelto (puede llevar la unidad en la pieza siguiente).
    if (/^\d+(?:\.\d+)?$/.test(f)) {
      const value = Number(f);
      if (next && UNITS[next] && !GLUED_ONLY_UNITS.has(next)) {
        const tok = measureTok(value, UNITS[next]);
        push(tok, tok.display);
        i++;
        continue;
      }
      // «12 un», «x 12»: cantidad del empaque. Solo cuenta si los DOS lados la
      // traen y es distinta («Huevo x 15» frente a «Huevo x 30»).
      if (next && COUNT_UNITS.has(next)) { tokens.push(packTok(value)); i++; continue; }
      if (prev === "x" || prev === "por") { tokens.push(packTok(value)); continue; }
      if (f.replace(".", "").length >= 5 && !f.includes(".")) continue; // código del proveedor
      push({ kind: "num", key: formatNumber(value), display: original, raw: value }, original);
      continue;
    }
    // Número pegado a su unidad: 750ml, 12a, 5.5oz, 100u, 4pack.
    const glued = /^(\d+(?:\.\d+)?)([a-z]+)$/.exec(f);
    if (glued) {
      const value = Number(glued[1]);
      const unitKey = glued[2];
      if (COUNT_UNITS.has(unitKey)) { tokens.push(packTok(value)); continue; }
      if (UNITS[unitKey]) {
        const tok = measureTok(value, UNITS[unitKey]);
        push(tok, tok.display);
        continue;
      }
      if (PRESENTATION[unitKey]) {
        push({ kind: "pres", key: `${PRESENTATION[unitKey]}:${formatNumber(value)}`, display: original }, original);
        continue;
      }
    }
    // «x12», «x500ml», «cjx500u», «cj24»: empaque del proveedor.
    const pack = /^(?:cj|cja|caja|paq|pqt|bto|dsp|display)?x?(\d+(?:\.\d+)?)([a-z]*)$/.exec(f);
    if (pack && PACK_PREFIX.test(f)) {
      const unit = UNITS[pack[2]];
      if (unit && !COUNT_UNITS.has(pack[2])) {
        const tok = measureTok(Number(pack[1]), unit);
        push(tok, tok.display);
      } else tokens.push(packTok(Number(pack[1])));
      continue;
    }
    // Letras y cifras mezcladas, o una fracción como «1/10»: un código del
    // producto (C1, P1, J2, 30x40, mil976).
    if ((/\d/.test(f) && /[a-z]/.test(f)) || /^\d+\/\d+$/.test(f)) {
      push({ kind: "code", key: f, display: original }, original);
      continue;
    }
    if (/^[\d.]*$/.test(f)) continue;
    if (f.length < 2) continue;
    // «sin sal», «no pasteurizada»: la palabra siguiente va negada. «no 5»
    // (número) no niega nada.
    if (f === "sin" || (f === "no" && next && /^\p{L}/u.test(next))) { negate = f; continue; }
    if (f === "no") continue;
    if (STOPWORDS.has(f)) {
      // En el nombre limpio se conservan («Crema de leche»), no al comparar.
      if (cleanWords.length && raw[i + 1]) cleanWords.push(original);
      continue;
    }
    if (SUBRECIPE.has(f)) { subrecipe = true; continue; }
    if (NOISE.has(f)) continue;
    if (PRESENTATION[f]) {
      // En los mensajes, la palabra completa: «media frente a botella».
      push({ kind: "pres", key: PRESENTATION[f], display: PRESENTATION[f] }, original);
      continue;
    }
    const expanded = ABBREVIATIONS[f];
    const prefix = negate ? "sin-" : "";
    const negWord = raw[i - 1]?.toLowerCase() ?? negate;
    push({
      kind: "word", key: prefix + stemWord(f), word: prefix + f, display: negate ? `${negWord} ${original}` : original,
      ...(expanded ? { expanded: prefix + stemWord(expanded) } : {}),
    }, negate ? `${negWord} ${expanded ?? original}` : expanded ?? original);
    negate = "";
  }
  return {
    tokens,
    identity: literalIdentity(text),
    subrecipe,
    cleanWords,
  };
}

/**
 * Nombre limpio para un insumo nuevo: sin empaque del proveedor ni códigos
 * largos, respetando cómo lo escribió la factura. Solo las palabras en
 * MAYÚSCULAS pasan a «Mayúscula inicial» («LIMON TAITI» → «Limon Taiti»),
 * salvo las cortas que no son una palabra común: siglas o marcas («AA», «XL»,
 * «BBQ», «UHT»). No se inventan tildes.
 */
export function cleanIngredientName(text: string): string {
  const parsed = parseItemName(text);
  const words = parsed.cleanWords.flatMap((w) => w.split(" ")).filter(Boolean);
  while (words.length && STOPWORDS.has(fold(words[words.length - 1]).toLowerCase())) words.pop();
  const cased = words.map((word) => {
    const lower = word.toLocaleLowerCase("es");
    const key = fold(lower).replace(/ñ/g, "n");
    if (STOPWORDS.has(key) || key === "sin" || key === "no") return lower;
    const letters = word.replace(/[^\p{L}]/gu, "");
    if (!letters || letters !== letters.toLocaleUpperCase("es") || letters === letters.toLocaleLowerCase("es")) return word;
    if (letters.length <= 3 && !BASIC_WORDS.has(stemWord(key))) return word;
    return lower.charAt(0).toLocaleUpperCase("es") + lower.slice(1);
  });
  const joined = cased.join(" ").replace(/\s+/g, " ").trim().slice(0, 120);
  if (!joined) return text.trim().slice(0, 120);
  return joined.charAt(0).toLocaleUpperCase("es") + joined.slice(1);
}

/* ─────────────────────────── Comparación ─────────────────────────── */

/** Distancia de edición (con trasposición), cortando en cuanto supera `max`. */
function editDistance(a: string, b: string, max: number): number {
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > max) return max + 1;
  const d: number[][] = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    let rowMin = Infinity;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
      rowMin = Math.min(rowMin, d[i][j]);
    }
    if (rowMin > max) return max + 1;
  }
  return d[a.length][b.length];
}

/**
 * Clave por sonido en español: h muda, letras dobles (no la «rr»: «pera» ≠
 * «perra»), z/s/c ante e-i, b/v, ll/y/i, qu/k, c/k, g/j ante e-i.
 * «taiti» = «tahiti», «syrope» = «sirope».
 */
export function phoneticKey(word: string): string {
  return word
    .replace(/(?<!c)h/g, "")
    .replace(/qu/g, "k")
    .replace(/c([ei])/g, "s$1")
    .replace(/c/g, "k")
    .replace(/z/g, "s")
    .replace(/v/g, "b")
    .replace(/ll/g, "y")
    .replace(/y/g, "i")
    .replace(/g([ei])/g, "j$1")
    .replace(/([^r])\1+/g, "$1");
}

/**
 * Vocabulario básico de comida, bebida e insumos de restaurante, con las
 * palabras que suenan igual que otras («tasa», «bazo», «valla», «baca»…).
 * Una palabra de esta lista, o que ya usa otro insumo del comercio, EXISTE:
 * dos palabras que existen nunca se funden por sonido ni por errata («taza»
 * y «tasa» son dos cosas). Solo se funde cuando una de las dos formas no
 * existe en ningún lado («taiti», «mozarella», «naraja»): ahí es una errata.
 */
const BASIC_WORDS = new Set([
  // Suenan igual (o casi) que otra palabra.
  "taza", "tasa", "vaso", "baso", "bazo", "vaca", "baca", "baya", "valla", "vaya", "barra", "vara", "pera", "perra",
  "pero", "perro", "poro", "porro", "taro", "tarro", "caro", "carro", "cero", "cerro", "casa", "caza", "caso",
  "cazo", "cola", "kola", "ola", "hola", "tubo", "tuvo", "sumo", "zumo", "cocer", "coser", "ciervo", "siervo", "bello",
  "vello", "rallar", "rayar", "rallado", "rayado", "malla", "maya", "pollo", "poyo", "basta", "vasta", "bota", "vota",
  "sabia", "savia", "hierba", "hierva", "haya", "halla", "asar", "azar", "cima", "sima", "losa", "loza", "masa", "maza",
  "cerrar", "serrar", "ciento", "siento", "abrasar", "abrazar", "bobina", "bovina", "botar", "votar", "graba", "grava",
  "cien", "sien", "seta", "cocido", "cosido", "mesa", "pozo", "poso", "rosa", "roza", "tuba", "bienes", "vienes",
  "beta", "veta", "corral", "coral", "parra", "para", "jarra", "jara", "torre", "mora", "cara", "foca", "foco", "gorra",
  "zorro", "hecho", "echo", "hojear", "ojear",
  // Comida y bebida.
  "leche", "queso", "huevo", "carne", "res", "cerdo", "pescado", "arroz", "frijol", "lenteja", "garbanzo", "papa",
  "yuca", "platano", "tomate", "cebolla", "ajo", "limon", "naranja", "mandarina", "mango", "fresa", "uva", "manzana",
  "pina", "banano", "aguacate", "zanahoria", "lechuga", "repollo", "pepino", "pimenton", "cilantro", "perejil", "apio",
  "maiz", "harina", "azucar", "sal", "aceite", "mantequilla", "crema", "yogur", "vino", "cerveza", "ron", "aguardiente",
  "whisky", "vodka", "ginebra", "tequila", "agua", "gaseosa", "jugo", "cafe", "te", "chocolate", "cacao", "vainilla",
  "canela", "pimienta", "comino", "oregano", "laurel", "tomillo", "romero", "albahaca", "salsa", "mayonesa", "mostaza",
  "vinagre", "pan", "galleta", "pasta", "tortilla", "arepa", "atun", "salmon", "camaron", "langostino", "pulpo",
  "pulpa", "calamar", "tocineta", "tocino", "jamon", "salchicha", "chorizo", "costilla", "lomo", "pechuga", "muslo",
  "ala", "mozzarella", "parmesano", "cheddar", "nata", "miel", "panela", "coco", "kiwi", "melon", "sandia", "papaya",
  "guayaba", "maracuya", "lulo", "tamarindo", "uchuva", "granadilla", "cereza", "ciruela", "durazno", "frambuesa",
  "arandano", "champinon", "hongo", "espinaca", "brocoli", "coliflor", "berenjena", "calabacin", "ahuyama",
  "remolacha", "rabano", "puerro", "jengibre", "aji", "chile", "jalapeno", "nuez", "almendra", "mani", "avellana",
  "pistacho", "semilla", "avena", "trigo", "cebada", "quinoa", "soya", "tofu", "hielo", "soda", "tonica", "limonada",
  "infusion", "aromatica", "caldo", "fondo", "consome", "gelatina", "levadura", "polvo", "bicarbonato", "maicena",
  "fecula", "almidon", "cuajada", "kumis", "suero", "ricotta", "gouda", "azul", "blanco", "negro", "rojo", "verde",
  "amarillo", "dulce", "salado", "picante", "fresco", "seco", "entero", "molido", "grande", "pequeno", "mediano",
  "light", "zero", "extra", "doble", "triple", "natural", "integral", "refinado", "pasteurizado", "descremado",
  "deslactosado", "semidescremado", "organico", "congelado", "ahumado", "tajado", "trucha", "tilapia", "mojarra",
  "bagre", "robalo", "corvina", "pargo", "sierra", "anchoa", "sardina", "mejillon", "almeja", "ostra", "cangrejo",
  "langosta", "pavo", "pato", "conejo", "cordero", "ternera", "chuleta", "solomillo", "punta", "anca", "falda",
  "sobrebarriga", "molleja", "higado", "chicharron", "morcilla", "butifarra",
  // Insumos y menaje.
  "bolsa", "servilleta", "plato", "cuchara", "tenedor", "cuchillo", "pitillo", "tapa", "caja", "papel", "toalla",
  "guante", "jabon", "detergente", "cloro", "desinfectante", "esponja", "botella", "lata", "copa", "bandeja",
  "contenedor", "envase", "domo", "icopor", "aluminio", "vinipel", "film", "carton", "palillo", "mezclador", "rollo",
  "tinta", "etiqueta", "gas", "carbon", "lena", "filtro", "trapero", "escoba", "balde", "limpiador", "ambientador",
  "gorro", "tapaboca", "delantal", "uniforme", "hoja", "vela", "fosforo", "encendedor",
].map(stemWord));

type Level = 1 | 0.9 | 0.85 | 0.75 | 0.6 | 0;

/**
 * Qué tan seguro es que dos palabras sean la misma. `a` es la del insumo del
 * catálogo y `b` la del texto (factura o nombre nuevo).
 */
function wordLevel(a: Tok, b: Tok, catalog: PreparedCatalog): Level {
  if (a.key === b.key) return 1;
  if ((a.expanded && a.expanded === b.key) || (b.expanded && b.expanded === a.key)) return 0.85;
  if (a.kind !== "word" || b.kind !== "word") return 0;
  if (a.word && b.word && isPluralPair(a.word, b.word)) return 1;
  const [short, long] = a.key.length <= b.key.length ? [a.key, b.key] : [b.key, a.key];
  // Sonido o errata solo si una de las dos formas no existe: no es palabra
  // común ni la usa otro insumo (la del catálogo ya está en su propio insumo).
  const knownA = BASIC_WORDS.has(a.key) || (catalog.df.get(a.key) ?? 0) >= 2;
  const knownB = BASIC_WORDS.has(b.key) || (catalog.df.get(b.key) ?? 0) >= 1;
  const fusible = !(knownA && knownB);
  // Misma palabra por sonido, escrita distinto: «taiti» = «tahiti».
  if (fusible && short.length >= 3 && phoneticKey(a.key) === phoneticKey(b.key)) return 0.9;
  // Prefijo abreviado («sauvig» → «sauvignon»), si el prefijo no es por sí
  // mismo una palabra del catálogo («tapa» no abrevia «tapaboca»).
  if (short.length >= 4 && long.length >= 6 && long.startsWith(short) && !catalog.vocabulary.has(short)
    && !BASIC_WORDS.has(short)) return 0.75;
  // Errata: una letra en palabras de 5+, dos en las de 9+, misma inicial.
  if (fusible && short.length >= 5 && a.key[0] === b.key[0]) {
    const max = short.length >= 9 ? 2 : 1;
    if (editDistance(phoneticKey(a.key), phoneticKey(b.key), max) <= max) return 0.6;
  }
  return 0;
}

type Prepared = { item: CatalogIngredient; parsed: ParsedName; former: ParsedName[] };

export type PreparedCatalog = {
  items: Prepared[];
  /** En cuántos insumos aparece cada palabra, número o código. */
  df: Map<string, number>;
  /** Cuántos insumos comparten cada nombre normalizado. */
  identities: Map<string, number>;
  vocabulary: Set<string>;
};

function isContent(t: Tok): boolean {
  return t.kind === "word" || t.kind === "code" || t.kind === "num";
}

/** Analiza el catálogo una vez (se reutiliza para todas las líneas de la factura). */
export function prepareCatalog(items: CatalogIngredient[]): PreparedCatalog {
  const df = new Map<string, number>();
  const identities = new Map<string, number>();
  const prepared = items.map((item) => {
    const parsed = parseItemName(item.name);
    for (const key of new Set(parsed.tokens.filter(isContent).map((t) => t.key))) df.set(key, (df.get(key) ?? 0) + 1);
    if (parsed.identity) identities.set(parsed.identity, (identities.get(parsed.identity) ?? 0) + 1);
    return { item, parsed, former: (item.formerNames ?? []).map(parseItemName) };
  });
  return { items: prepared, df, identities, vocabulary: new Set(df.keys()) };
}

/** Peso de una palabra: más rara en el catálogo del comercio, más pesa. */
function weight(catalog: PreparedCatalog, key: string): number {
  const n = catalog.items.length;
  return Math.log(1 + (n + 1) / ((catalog.df.get(key) ?? 0) + 1));
}

/** Palabras comunes en este catálogo: coincidir solo en ellas no basta. */
function isGeneric(catalog: PreparedCatalog, key: string): boolean {
  return (catalog.df.get(key) ?? 0) >= Math.max(4, Math.ceil(catalog.items.length * 0.006));
}

/**
 * Palabras pegadas o partidas: «mil976» = «mil 976», «cocacola» = «coca
 * cola». Une dos piezas seguidas si el otro lado las trae como una sola.
 */
function joinCodes(tokens: Tok[], other: Tok[]): Tok[] {
  const keys = new Set(other.filter((t) => t.kind === "code" || t.kind === "word").map((t) => t.key));
  const out: Tok[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const a = tokens[i];
    const b = tokens[i + 1];
    const joinable = b && (a.kind === "word" || a.kind === "code") && (b.kind === "num" || b.kind === "word");
    if (joinable && keys.has(a.key + b.key)) {
      out.push({ kind: b.kind === "num" ? "code" : "word", key: a.key + b.key, display: `${a.display} ${b.display}` });
      i++;
    } else out.push(a);
  }
  return out;
}

type Comparison = {
  /** Cuántas palabras del insumo aparecen en el texto. */
  matchedCount: number;
  score: number;
  strong: boolean;
  candidate: boolean;
  sameCore: boolean;
  reasons: CandidateReason[];
  conflicts: CandidateConflict[];
};

function compare(cat: ParsedName, txt: ParsedName, catalog: PreparedCatalog): Comparison | null {
  if (!cat.tokens.length || !txt.tokens.length) return null;
  const sameCore = cat.identity === txt.identity;
  // El mismo nombre salvo singular/plural, palabra por palabra («Papa» y
  // «PAPAS»): candidato fuerte «parece el mismo», NUNCA automático.
  const idC = cat.identity.split(" ");
  const idT = txt.identity.split(" ");
  const samePlural = !sameCore && idC.length === idT.length
    && idC.every((w, i) => w === idT[i] || isPluralPair(w, idT[i]));
  const cTokens = joinCodes(cat.tokens, txt.tokens);
  const tTokens = joinCodes(txt.tokens, cTokens);
  const cContent = cTokens.filter(isContent);
  const tContent = tTokens.filter(isContent);
  if (!cContent.length || !tContent.length) return null;

  // Emparejar palabras: primero las coincidencias más seguras.
  const pairs: { ci: number; ti: number; level: Level }[] = [];
  cContent.forEach((c, ci) => tContent.forEach((t, ti) => {
    if (c.kind === "num" || t.kind === "num") {
      if (c.kind === t.kind && c.key === t.key) pairs.push({ ci, ti, level: 1 });
      return;
    }
    const level = wordLevel(c, t, catalog);
    if (level) pairs.push({ ci, ti, level });
  }));
  pairs.sort((a, b) => b.level - a.level);
  const matchedC = new Map<number, Level>();
  const matchedT = new Map<number, Level>();
  for (const p of pairs) {
    if (matchedC.has(p.ci) || matchedT.has(p.ti)) continue;
    matchedC.set(p.ci, p.level);
    matchedT.set(p.ti, p.level);
  }
  if (matchedC.size === 0) return null;

  // Un número que no coincide es una diferencia (se marca abajo), no falta de
  // parecido: «TAPA PLASTICA 083» se parece a «Tapa plástica 082».
  // Solo si el otro lado trae OTRO número en su lugar; un número de un solo
  // lado («1800» Silver frente a «Patron» Silver) sigue contando.
  const freeNumsC = cContent.filter((t, i) => t.kind === "num" && !matchedC.has(i)).length;
  const freeNumsT = tContent.filter((t, i) => t.kind === "num" && !matchedT.has(i)).length;
  const swapped = Math.min(freeNumsC, freeNumsT) > 0;
  const wC = cContent.map((t, i) => (swapped && t.kind === "num" && !matchedC.has(i) ? 0 : weight(catalog, t.key)));
  const wT = tContent.map((t, i) => (swapped && t.kind === "num" && !matchedT.has(i) ? 0 : weight(catalog, t.key)));
  const total = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
  const recallC = total(wC.map((w, i) => w * (matchedC.get(i) ?? 0))) / total(wC);
  const recallT = total(wT.map((w, i) => w * (matchedT.get(i) ?? 0))) / total(wT);
  const score = Math.sqrt(recallC * recallT);
  // Lo que coincidió debe incluir algo distintivo (no solo «salsa», «agua»…).
  // Una errata solo cuenta en palabras largas (8+): «cereza» no es «cerveza».
  const distinctive = [...matchedC.entries()].some(([ci, level]) => !isGeneric(catalog, cContent[ci].key)
    && (level >= 0.75 || (level === 0.6 && cContent[ci].key.length >= 8)));
  // Una de las palabras más distintivas de cada lado debe estar en el otro:
  // una palabra secundaria compartida («Azúcar Blanca» y «Cebolla Blanca») no
  // basta, salvo que el nombre del insumo esté casi entero en el texto.
  const topMatched = (w: number[], matched: Map<number, Level>) => {
    const max = Math.max(...w);
    return w.some((x, i) => x >= max - 1e-9 && (matched.get(i) ?? 0) >= 0.6);
  };
  const topC = topMatched(wC, matchedC);
  const topT = topMatched(wT, matchedT);
  // El mismo nombre normalizado siempre es candidato fuerte, aunque sus
  // palabras sean comunes («Mora x kg» y «MORA x kg»).
  // El nombre del insumo entero abre el texto («Desinfectante» →
  // «DESINFECTANTE MULTIUSOS LAVANDA»): candidato, aunque el texto sea largo.
  const leading = cContent.every((c, i) => (matchedC.get(i) ?? 0) >= 0.75
    && pairs.some((p) => p.ci === i && p.ti === i && p.level === matchedC.get(i)));
  const candidate = sameCore || samePlural || (distinctive && (
    (leading && recallT >= 0.25)
    || (recallC >= 0.5 && recallT >= 0.4 && ((topC && topT) || (recallC >= 0.7 && recallT >= 0.45)))));
  const strong = sameCore || samePlural || (candidate && score >= 0.68 && recallC >= 0.6 && recallT >= 0.45
    && topC && (topT || recallT >= 0.6));

  // Diferencias.
  const conflicts: CandidateConflict[] = [];
  const extraText: string[] = [];
  const extraCatalog: string[] = [];
  const freeT = tContent.map((t, i) => (matchedT.has(i) ? null : t)).filter((t): t is Tok => !!t);
  const freeC = cContent.map((t, i) => (matchedC.has(i) ? null : t)).filter((t): t is Tok => !!t);
  // Medidas: misma dimensión con otro valor, o presentes en un solo lado. Un
  // número suelto igual al de la medida («Vino 750» y «750 ml») no es diferencia.
  const mC = cTokens.filter((t) => t.kind === "measure");
  const mT = tTokens.filter((t) => t.kind === "measure");
  const usedT = new Set<Tok>();
  const usedC = new Set<Tok>();
  for (const c of mC) {
    const same = mT.find((t) => !usedT.has(t) && t.key === c.key);
    if (same) { usedT.add(same); usedC.add(c); continue; }
    const bare = freeT.find((t) => t.kind === "num" && t.raw === c.raw && !usedT.has(t));
    if (bare) { usedT.add(bare); usedC.add(c); continue; }
    const other = mT.find((t) => !usedT.has(t) && t.dim === c.dim);
    if (other) {
      usedT.add(other); usedC.add(c);
      conflicts.push({ kind: "measure", catalog: c.display, text: other.display });
    }
  }
  for (const t of mT) {
    if (usedT.has(t)) continue;
    const bare = freeC.find((c) => c.kind === "num" && c.raw === t.raw && !usedC.has(c));
    if (bare) { usedC.add(bare); usedT.add(t); }
  }
  // Números de los dos lados que no coinciden: «12 frente a 18».
  const numsT = freeT.filter((t) => t.kind === "num" && !usedT.has(t));
  const numsC = freeC.filter((t) => t.kind === "num" && !usedC.has(t));
  for (let k = 0; k < Math.min(numsT.length, numsC.length); k++) {
    conflicts.push({ kind: "number", catalog: numsC[k].display, text: numsT[k].display });
    usedT.add(numsT[k]); usedC.add(numsC[k]);
  }
  // Cantidad del empaque: solo si los dos lados la traen y no coincide.
  const kC = cTokens.filter((t) => t.kind === "pack");
  const kT = tTokens.filter((t) => t.kind === "pack");
  if (kC.length && kT.length && !kC.some((c) => kT.some((t) => t.key === c.key))) {
    conflicts.push({ kind: "number", catalog: kC[0].display, text: kT[0].display });
  }
  // Presentación: media frente a botella.
  const pC = cTokens.filter((t) => t.kind === "pres");
  const pT = tTokens.filter((t) => t.kind === "pres");
  const pCOnly = pC.filter((c) => !pT.some((t) => t.key === c.key));
  const pTOnly = pT.filter((t) => !pC.some((c) => c.key === t.key));
  if (pCOnly.length && pTOnly.length) {
    conflicts.push({ kind: "presentation", catalog: pCOnly[0].display, text: pTOnly[0].display });
    usedC.add(pCOnly[0]); usedT.add(pTOnly[0]);
  }
  // Todo lo demás que esté en un solo lado.
  for (const t of [...freeT, ...mT, ...pTOnly]) if (!usedT.has(t)) extraText.push(t.display);
  for (const c of [...freeC, ...mC, ...pCOnly]) if (!usedC.has(c)) extraCatalog.push(c.display);
  if (extraText.length) conflicts.push({ kind: "extra_text", words: extraText });
  if (extraCatalog.length) conflicts.push({ kind: "extra_catalog", words: extraCatalog });
  if (cat.subrecipe !== txt.subrecipe) conflicts.push({ kind: "subrecipe" });

  const levels = [...matchedC.values()];
  const reasons: CandidateReason[] = [];
  if (sameCore) reasons.push("same_name");
  else if (samePlural) reasons.push("plural");
  else if (conflicts.length === 0 && levels.every((l) => l === 1)) reasons.push("same_words");
  if (levels.includes(0.6) || levels.includes(0.9)) reasons.push("spelling");
  if (levels.includes(0.85) || levels.includes(0.75)) reasons.push("abbreviation");
  return { matchedCount: matchedC.size, score, strong, candidate, sameCore, reasons, conflicts };
}

/**
 * Los insumos más parecidos a `text`, con la regla de emparejamiento
 * automático (mismo nombre normalizado, único y activo).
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

  const found: IngredientCandidate[] = [];
  // «Mismo tipo de producto»: insumos cuya palabra principal (la primera) es
  // la del texto («HUEVOS AA X 30» → «Huevo Rojo»). Candidatos débiles: no
  // disparan la barrera, pero se ven antes de crear. Con una palabra muy
  // común en el catálogo (salsa, agua, bolsa…) solo si coincide otra más.
  const head = parsed.tokens.find((t) => t.kind === "word");
  const headGeneric = head ? (prepared.df.get(head.key) ?? 0) >= Math.max(6, Math.ceil(prepared.items.length * 0.008)) : true;
  const sameKind: IngredientCandidate[] = [];
  for (const { item, parsed: itemParsed, former } of prepared.items) {
    if (exclude.has(item.id)) continue;
    let best = compare(itemParsed, parsed, prepared);
    let viaAlias = false;
    const supplierNames = aliasTexts.get(item.id);
    for (const aliasParsed of supplierNames ? former.concat(supplierNames) : former) {
      const viaText = compare(aliasParsed, parsed, prepared);
      if (viaText?.candidate && (!best?.candidate || viaText.score > best.score)) {
        // Un alias parecido solo da una pista. Los exactos se resuelven en invoiceMatch.
        best = { ...viaText, sameCore: false, reasons: viaText.reasons.filter((r) => r !== "same_name") };
        viaAlias = true;
      }
    }
    if (!best?.candidate) {
      const itemHead = itemParsed.tokens.find((t) => t.kind === "word");
      const level = head && itemHead ? wordLevel(itemHead, head, prepared) : 0;
      if (best && level >= 0.9 && (!headGeneric || best.matchedCount >= 2)) {
        sameKind.push({
          id: item.id, name: item.name, measureKind: item.measureKind, active: item.active !== false,
          score: Math.round(best.score * 1000) / 1000, strong: false, sameCore: false, looksSame: false,
          reasons: ["same_kind"], conflicts: best.conflicts,
        });
      }
      continue;
    }
    const reasons = [...best.reasons];
    if (viaAlias) reasons.push("supplier_alias");
    else if (supplierItems.has(item.id)) reasons.push("supplier_history");
    const bonus = viaAlias || supplierItems.has(item.id) ? 0.05 : 0;
    found.push({
      id: item.id,
      name: item.name,
      measureKind: item.measureKind,
      active: item.active !== false,
      score: Math.min(1, Math.round((best.score + bonus) * 1000) / 1000),
      strong: best.strong,
      sameCore: best.sameCore,
      looksSame: best.strong && best.conflicts.length === 0,
      reasons,
      conflicts: best.conflicts,
    });
  }
  // Otra medida, otro número, otra presentación o una subreceta pesan más que
  // unas palabras de más: «…375 ml» va detrás de «Vino …» para un texto de 750 ml.
  const hard = (c: IngredientCandidate) => c.conflicts.filter((x) => x.kind !== "extra_text" && x.kind !== "extra_catalog").length;
  found.sort((a, b) =>
    Number(b.sameCore) - Number(a.sameCore)
    || Number(b.looksSame) - Number(a.looksSame)
    || hard(a) - hard(b)
    || Number(b.strong) - Number(a.strong)
    || b.score - a.score
    || Number(b.active) - Number(a.active)
    || a.name.localeCompare(b.name, "es"));

  // Automático: el mismo nombre normalizado, un solo insumo con ese nombre, activo.
  const top = found[0];
  const auto = top && top.sameCore && top.active && (prepared.identities.get(parsed.identity) ?? 0) === 1 ? top : null;
  sameKind.sort((a, b) => b.score - a.score || Number(b.active) - Number(a.active) || a.name.localeCompare(b.name, "es"));
  const all = [...found, ...sameKind.slice(0, MAX_SAME_KIND)];
  return { cleanName, candidates: all.slice(0, options.limit ?? MAX_CANDIDATES), auto };
}

/**
 * Candidatos fuertes que una creación debe haber confirmado explícitamente
 * («es un insumo nuevo»), tengan o no diferencias. La barrera del servidor y
 * el aviso del navegador usan exactamente esta regla.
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

/** Algo que se va a crear en una misma petición (líneas de factura, filas de importación). */
export type NewIngredientEntry = {
  name: string;
  measureKind: CandidateMeasureKind;
  /** Índices de otras entradas que una persona confirmó como distintas. */
  distinctFrom?: Iterable<number>;
};

/**
 * Dos entradas nuevas que parecen el mismo insumo (`index` > `otherIndex`).
 * `exactName`: el MISMO nombre con otra unidad de medida; no pueden ser dos
 * insumos (el nombre es único en el comercio): una sola o se renombra una.
 */
export type SimilarNewPair = { index: number; otherIndex: number; sameName: boolean; exactName: boolean };

/**
 * Entradas NUEVAS de una misma petición que parecen el mismo insumo entre sí
 * («Limon tahiti» y «Limon taiti», o el mismo nombre con otra medida): sin
 * esta comparación se crearían dos. El mismo nombre (literal) con la misma
 * medida no es un par: se crea uno y las dos líneas lo usan, y esa segunda
 * ya no se vuelve a comparar con nadie. La barrera del servidor y el aviso de
 * la pantalla usan exactamente esta regla.
 */
/**
 * Dos insumos nuevos son EL MISMO (se crea uno y se reutiliza): misma unidad
 * de medida y el mismo nombre, exacto o literal tras normalizar. La barrera
 * del servidor (`sameAsCreated`) y `similarNewEntries` usan esta regla.
 */
export function sameNewEntry(
  a: { name: string; measureKind: CandidateMeasureKind },
  b: { name: string; measureKind: CandidateMeasureKind },
): boolean {
  if (a.measureKind !== b.measureKind || !a.name.trim() || !b.name.trim()) return false;
  return a.name.trim() === b.name.trim() || parseItemName(a.name).identity === parseItemName(b.name).identity;
}

export function similarNewEntries(entries: (NewIngredientEntry | null)[]): SimilarNewPair[] {
  const pairs: SimilarNewPair[] = [];
  const distinct = entries.map((e) => new Set(e?.distinctFrom ?? []));
  const merged = entries.map(() => false);
  for (let j = 0; j < entries.length; j++) {
    const b = entries[j];
    if (!b?.name.trim()) continue;
    // Igual a otra anterior (mismo nombre literal y medida): la reutiliza.
    if (entries.slice(0, j).some((a) => a && sameNewEntry(a, b))) {
      merged[j] = true;
      continue;
    }
    for (let i = 0; i < j; i++) {
      const a = entries[i];
      if (!a?.name.trim() || merged[i]) continue;
      const exactName = a.name.trim() === b.name.trim();
      // «Son dos distintos» no vale con el mismo nombre exacto.
      if (!exactName && (distinct[j].has(i) || distinct[i].has(j))) continue;
      const c = exactName
        ? null
        : findIngredientCandidates(b.name, [{ id: "a", name: a.name, measureKind: a.measureKind }], { limit: 1 }).candidates[0];
      if (!exactName && (!c || (!c.sameCore && !c.strong))) continue;
      pairs.push({ index: j, otherIndex: i, sameName: exactName || !!c?.sameCore, exactName });
      break;
    }
  }
  return pairs;
}
