// Red conservadora para cifras y un léxico cerrado. No intenta interpretar
// paráfrasis sin cifras ni palabras del léxico. Eso corresponde al prompt y
// a la evaluación de conversaciones.
function tokenize(s: string) {
  const plain = s.normalize("NFKD").toLowerCase().replace(/\p{M}/gu, "").replace(/\p{Nd}/gu, ch => {
    const code = ch.codePointAt(0)!;
    if (code < 128) return ch;
    // Cada bloque Unicode Nd contiene diez dígitos consecutivos.
    let first = code;
    while (/\p{Nd}/u.test(String.fromCodePoint(first - 1))) first--;
    return String((code - first) % 10);
  });
  // Conservar el prefijo + para distinguir un teléfono de una tarifa.
  return plain.replace(/\+\d(?:[ -]?\d){9,14}(?!\d)/g, phone => phone.replace(/[ -]/g, "")).match(/\d+(?:[.,]\d+|[ ']\d{3}(?!\d))*|[\p{L}]+|[^\s]/gu) ?? [];
}

function classes(entries: Record<string, string>) {
  return new Map(Object.entries(entries).flatMap(([key, values]) =>
    values.split("|").map(v => [v, key] as const)));
}

const counts = classes({
  table: "mesa|mesas|table|tables",
  site: "sede|sedes|site|sites|unidade|unidades",
  location: "local|locales|location|locations|loja|lojas",
  branch: "sucursal|sucursales|branch|branches|filial|filiais",
  point: "punto|puntos|point|points|ponto|pontos",
  waiter: "mesero|meseros|mesera|meseras|waiter|waiters|server|servers|garcom|garcons|garconete|garconetes",
  staff: "empleado|empleados|empleada|empleadas|employee|employees|funcionario|funcionarios|funcionaria|funcionarias",
  people: "persona|personas|person|people|pessoa|pessoas",
  till: "caja|cajas|cash register|cash registers|caixa|caixas",
  printer: "impresora|impresoras|printer|printers|impressora|impressoras",
  tablet: "tablet|tablets|tableta|tabletas",
  operation: "ano de operacion|anos de operacion|year in business|years in business|year of operation|years of operation|ano de operacao|anos de operacao",
});
const units = classes({
  second: "segundo|segundos|second|seconds|sec|secs",
  minute: "minuto|minutos|minute|minutes|min|mins",
  hour: "hora|horas|hour|hours|h|hr|hrs",
  day: "dia|dias|day|days",
  week: "semana|semanas|week|weeks",
  month: "mes|meses|month|months",
  year: "ano|anos|year|years",
  percent: "%|por ciento|por cento|percent",
  mm: "mm|milimetros|millimeters",
});
const currencies = new Set("$ € £ ¥ cop usd eur mxn brl peso pesos dolar dolares dollar dollars real reais euros".split(" "));
const scales = new Set("mil millon millones luca lucas palo palos k thousand million millions milhao milhoes".split(" "));
const billing = new Set(["al mes", "por mes", "mensual", "mensuales", "por local", "por sede", "/ mes",
  "monthly", "per month", "per location", "per site", "per branch", "/ month", "mensal", "mensais", "por loja", "por unidade"]);
const isDigit = (s: string) => /^\d/.test(s);
const join = (tokens: string[], start: number, size: number) => tokens.slice(start, start + size).join(" ");
function unitOf(map: Map<string, string>, t: string[], start: number) {
  return map.get(join(t, start, 3)) ?? map.get(join(t, start, 2)) ?? map.get(t[start]);
}

// Una cifra desconocida nunca se aprueba por coincidencia con un número
// suelto de la ficha (por ejemplo el índice de una lista).
function quantity(t: string[], i: number): string | null {
  const n = t[i], prev = t[i - 1], next = t[i + 1];
  const start = ["-", "‐", "‑", "–"].includes(next) ? i + 2 : i + 1;
  const scale = scales.has(t[start]) ? t[start] : "";
  const end = start + Number(!!scale);
  const currency = currencies.has(prev) ? prev : currencies.has(t[end]) ? t[end] : "";
  const period = [t[end], join(t, end, 2), join(t, end + 1, 2), prev, join(t, Math.max(0, i - 2), 2)]
    .find(v => billing.has(v));
  if (currency || scale || period)
    return ["price", currency, n, scale, period].join(":");
  // Teléfonos, años civiles y formatos identificados explícitamente como
  // versión u hora no son cantidades. La señal monetaria tiene prioridad.
  if (/^(19|20)\d\d$/.test(n) && !units.has(next) && !counts.has(next)) return null;
  if (/^\d{10,15}$/.test(n.replaceAll(" ", "")) && (prev === "+" || /^3\d{9}$/.test(n) ||
      ["telefono", "al", "phone", "call", "telefone"].includes(prev))) return null;
  if (["version", "versao"].includes(prev) && /^\d\.\d$/.test(n)) return null;
  if (["las", "at", "as"].includes(prev) && /^(?:[01]?\d|2[0-3])\.[0-5]\d$/.test(n)) return null;
  if (!/^\d{1,3}$/.test(n)) return "price:" + n;
  const count = unitOf(counts, t, start);
  if (count) return "count:" + count + ":" + Number(n);
  const unit = unitOf(units, t, start);
  return unit ? unit + ":" + Number(n) : "unknown";
}

const free = new Set(["gratis", "gratuito", "gratuita", "free", "sin costo", "sin coste", "no cost", "sem custo", "de graca"]);
const trial = new Set(["prueba", "probar", "trial", "try", "teste", "testar"]);
const offers = new Set(("descuento descuentos promocion promociones oferta ofertas rebaja rebajas discount discounts promotion offer " +
  "promocao promocoes desconto descontos").split(" "));
const commitments = new Set(["mitad de precio", "mitad del precio", "half price", "half off", "meio preco", "metade do preco",
  "sin comision", "sin comisiones", "cero comisiones", "zero fees", "no fees", "sem taxas", "zero comissoes",
  "manana mismo", "hoy mismo", "ready today", "ready tomorrow", "by tomorrow", "amanha mesmo", "hoje mesmo",
  "para siempre", "forever", "para sempre"]);
const written = new Set(("un una dos tres cuatro cinco seis siete ocho nueve diez quince veinte treinta cien ciento quinientos " +
  "one two three four five six seven eight nine ten fifteen twenty thirty hundred " +
  "um uma dois duas quatro seis sete oito nove dez quinze vinte trinta cem quinhentos").split(" "));

export function commitmentGate(product: string, approved: string, customer: string[]) {
  const keys = new Set<string>();
  function collect(text: string, countsOnly: boolean) {
    const tokens = tokenize(text);
    tokens.forEach((token, i) => {
      if (!isDigit(token)) return;
      const key = quantity(tokens, i);
      if (key && key !== "unknown" && (!countsOnly || key.startsWith("count:"))) keys.add(key);
    });
  }
  collect(product, false);
  collect(approved, false);
  for (const text of customer) collect(text, true);
  const extra = " " + tokenize(approved).join(" ") + " ";
  const facts = " " + tokenize(product).join(" ") + " ";
  const supportsTrial = facts.includes(" 30 dias gratis ") || extra.includes(" prueba gratis ");
  return (text: string) => {
    const t = tokenize(text);
    return t.some((word, i) => {
      if (isDigit(word)) {
        const key = quantity(t, i);
        if (["x", "×"].includes(t[i + 1]) && isDigit(t[i + 2]))
          return !extra.includes(" " + join(t, i, 3) + " ");
        if (i >= 2 && ["x", "×"].includes(t[i - 1]) && isDigit(t[i - 2])) return false;
        return key !== null && !keys.has(key);
      }
      const two = join(t, i, 2);
      // En inglés «offer» también es verbo al presentar la prueba.
      if (word === "offer" && supportsTrial && t.slice(i + 1, i + 7).includes("trial")) return false;
      if (free.has(word) || free.has(two)) {
        const nearby = t.slice(Math.max(0, i - 4), i + 5);
        if (supportsTrial && (nearby.some(v => trial.has(v)) || ["30 dias", "30 days"].includes(join(t, i - 2, 2)))) return false;
        return !extra.includes(" " + join(t, i, 3) + " ");
      }
      if (written.has(word) && (units.has(t[i + 1]) || currencies.has(t[i + 1])))
        return !facts.includes(" " + two + " ") && !extra.includes(" " + two + " ");
      if (offers.has(word)) return !extra.includes(" " + join(t, i, 3) + " ");
      if (scales.has(word) && !isDigit(t[i - 1])) return !extra.includes(" " + word + " ");
      return [word, two, join(t, i, 3)].some(v => commitments.has(v) && !extra.includes(" " + v + " "));
    });
  };
}
