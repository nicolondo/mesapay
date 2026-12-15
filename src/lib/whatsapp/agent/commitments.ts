// Unicode asigna Nd en bloques consecutivos de diez, incluso cuando hay
// varios alfabetos numéricos contiguos. Conservar las divisas y separadores.
export function digits(s: string) {
  return s.normalize("NFKC").replace(/\p{Nd}/gu, ch => {
    const n = ch.codePointAt(0)!;
    if (n < 128) return ch;
    let first = n;
    while (/\p{Nd}/u.test(String.fromCodePoint(first - 1))) first--;
    return String((n - first) % 10);
  });
}

const words = (s: string) => digits(s).toLowerCase().normalize("NFD").replace(/\p{M}/gu, "")
  .replace(/(\d)\s*[×x]\s*(\d)/g, "$1x$2").match(/[a-z0-9]+/g) ?? [];

const relative = ["manana mismo", "hoy mismo", "hoy sin falta", "ready today", "ready tomorrow", "by tomorrow",
  "today for sure", "amanha mesmo", "hoje mesmo", "para sempre", "para siempre", "forever"];
const deals = ["mitad de precio", "mitad del precio", "half price", "half off", "meio preco", "metade do preco",
  "sin comision", "sin comisiones", "no fees", "sem taxas", "sin costo", "sin coste", "no cost", "sem custo", "de graca"];
const offers = new Set("gratis gratuito gratuita free desconto descuentos descuento promociones promocion oferta ofertas discount discounts promotion promotions promocao".split(" "));
const numbers = new Set(("cero un una dos tres cuatro cinco seis siete ocho nueve diez once doce trece catorce quince veinte treinta cuarenta cincuenta sesenta setenta ochenta noventa cien ciento doscientos trescientos cuatrocientos quinientos seiscientos setecientos ochocientos novecientos " +
  "zero one two three four five six seven eight nine ten fifteen twenty thirty forty fifty sixty seventy eighty ninety hundred thousand million " +
  "um uma dois duas tres quatro seis sete oito nove dez quinze vinte trinta quarenta cinquenta cem duzentos trezentos quatrocentos quinhentos mil millon").split(" "));
const units = new Set(("peso pesos dolares dollars real reais euros comision comisiones comissoes taxas fees percent " +
  "minuto minutos minutes hora horas hours dia dias day days semana semanas week weeks mes meses month months ano anos year years").split(" "));
const trial = ["30 dias gratis", "prueba gratis de 30 dias", "prueba gratuita de 30 dias", "30 day free trial",
  "30 days free", "free 30 day trial", "free trial for 30 days", "30 dias de teste gratis", "teste gratis de 30 dias"];

// Las menciones de descuentos en las instrucciones de la ficha no autorizan
// promociones. Autorizar frases completas y sólo las traducciones conocidas
// de la prueba. Un plazo en palabras conserva el contexto del compromiso.
export function commitmentGate(product: string, approved: string) {
  const phrases = [...relative, ...deals];
  const facts = " " + words(product).join(" ") + " ";
  const extra = " " + words(approved).join(" ") + " ";
  const includes = (source: string, phrase: string) => source.includes(" " + phrase + " ");
  const verified = (phrase: string) => includes(facts, phrase) || includes(extra, phrase);
  return (message: string) => {
    let text = " " + words(message).join(" ") + " ";
    if (includes(facts, "30 dias gratis")) {
      for (const phrase of trial) text = text.replaceAll(" " + phrase + " ", " ");
    }
    for (const phrase of phrases) {
      if (includes(text, phrase) && !verified(phrase)) return true;
    }
    const tokens = text.trim().split(" ");
    return tokens.some((word, i) => {
      if (offers.has(word)) {
        // La mención aislada en otra oferta no aprueba una promesa nueva.
        const local = tokens.slice(i, i + 3).join(" ");
        return !includes(extra, local) && !includes(extra, tokens.join(" "));
      }
      if (/^\d+x\d+$/.test(word)) return !verified(word);
      if (!numbers.has(word) || numbers.has(tokens[i - 1])) return false;
      let end = i + 1;
      while (numbers.has(tokens[end])) end++;
      if (!units.has(tokens[end])) return false;
      const begin = ["en", "in", "em"].includes(tokens[i - 1]) ? i - 1 : i;
      return !verified(tokens.slice(begin, end + 1).join(" "));
    });
  };
}
