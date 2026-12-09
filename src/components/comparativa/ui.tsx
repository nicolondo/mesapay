import { eyebrow } from "@/components/landing/links";
import { GLIFO, type Valor } from "@/content/competencia";

/**
 * Piezas compartidas de /comparativa.
 *
 * El lenguaje visual es el de la landing (bone/ink/terracotta, serif de
 * display, mono para códigos y cifras) pero en registro de informe: reglas
 * finas en vez de tarjetas con sombra, y las tablas como protagonista.
 *
 * Sin texto literal: todo lo que se ve llega por props desde un componente
 * que tradujo con next-intl.
 */

export const section = "border-t border-hairline py-14 sm:py-16 lg:py-20";
export const container = "mx-auto max-w-6xl px-4 sm:px-6 lg:px-8";
/** Ancho de lectura cómoda para los párrafos (menos de 80 caracteres). */
export const prose = "max-w-[62ch] text-[16px] leading-relaxed text-ink-3";
export const h2 =
  "font-display text-[32px] leading-[1.08] tracking-[-0.02em] text-balance sm:text-[40px]";
export const h3 = "font-display text-[22px] leading-[1.15] tracking-[-0.01em] sm:text-[25px]";
/** Códigos (A1, P2, COP) y cifras: mono con cifras tabulares. */
export const code = "font-mono text-[12px] uppercase tracking-[0.08em]";
export const money = "font-mono tabular text-[15px] tracking-[-0.01em]";

export function Eyebrow({ children }: { children: React.ReactNode }) {
  return <p className={`${eyebrow} text-terracotta-2`}>{children}</p>;
}

export function SectionHead({
  id,
  eyebrow: eb,
  title,
  children,
}: {
  id: string;
  eyebrow: string;
  title: string;
  children?: React.ReactNode;
}) {
  // El ancla va en el contenedor, no en el h2: con la cabecera fija, un
  // `scroll-mt` sólo en el título deja el rótulo tapado al saltar aquí.
  return (
    <div id={id} className="max-w-3xl scroll-mt-28">
      <Eyebrow>{eb}</Eyebrow>
      <h2 className={`${h2} mt-3`}>{title}</h2>
      {children ? <div className="mt-4 space-y-3">{children}</div> : null}
    </div>
  );
}

/**
 * Envoltura de tabla ancha: se desplaza en horizontal, es foco de teclado y
 * se anuncia como región con el nombre de la tabla. Sin esto, una tabla
 * desbordada queda inalcanzable sin ratón.
 */
export function TableScroll({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string;
  children: React.ReactNode;
}) {
  return (
    <>
      {hint ? (
        <p className="mt-6 text-[13px] text-muted lg:hidden" aria-hidden>
          {hint}
        </p>
      ) : null}
      <div
        role="region"
        aria-label={label}
        tabIndex={0}
        className="cmp-scroll mt-3 overflow-x-auto border-y border-hairline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink"
      >
        {children}
      </div>
    </>
  );
}

export const table = "w-full border-collapse text-left text-[14px]";
export const caption = "sr-only";
/** `cmp-th` / `cmp-td` viven en globals.css: se repiten en ~4.000 celdas y
 * como utilidades sueltas el string viajaba entero en cada una. */
export const th = "cmp-th";
export const td = "cmp-td";

/** Celda de la matriz: glifo + nombre accesible del valor. Nunca sólo color. */
export function ValorGlifo({ valor, label }: { valor: Valor; label: string }) {
  return (
    <>
      <span aria-hidden className={`cmp-g cmp-g-${valor}`}>
        {GLIFO[valor]}
      </span>
      <span className="sr-only">{label}</span>
    </>
  );
}

/** Dato con su fuente: el enlace lleva la evidencia en su nombre accesible. */
export function FuenteLink({
  url,
  label,
  title,
  children,
  className = "",
}: {
  url: string | null;
  label: string;
  title?: string;
  children: React.ReactNode;
  className?: string;
}) {
  if (!url) {
    return (
      <span className={className} title={title}>
        {children}
      </span>
    );
  }
  return (
    <a
      href={url}
      target="_blank"
      rel="noopener noreferrer nofollow"
      aria-label={label}
      title={title}
      className={className ? `cmp-src ${className}` : "cmp-src"}
    >
      {children}
    </a>
  );
}

/** Nota en el idioma del estudio (español), marcada para lectores y buscadores. */
export function Evidencia({
  children,
  className = "",
}: {
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <span lang="es" className={className}>
      {children}
    </span>
  );
}

/**
 * Texto de evidencia que trae su URL pegada al final («… https://x/y»).
 * Se publica la frase y el enlace aparte, para no imprimir una URL cruda
 * dentro de una tabla.
 */
export function EvidenciaConEnlace({ texto }: { texto: string }) {
  const urls = texto.match(/https?:\/\/\S+/g) ?? [];
  const limpio = texto.replace(/https?:\/\/\S+/g, "").replace(/\s*\|\s*$/, "").trim();
  return (
    <>
      <Evidencia>{limpio}</Evidencia>
      {urls.map((u) => (
        <span key={u}>
          {" "}
          <a
            href={u}
            target="_blank"
            rel="noopener noreferrer nofollow"
            className="cmp-src text-[12.5px] underline"
          >
            {u.replace(/^https?:\/\/(www\.)?/, "").replace(/\/$/, "")}
          </a>
        </span>
      ))}
    </>
  );
}

/**
 * Cita literal de una fuente, entrecomillada y con su idioma propio.
 * Varias fuentes citan en inglés: envolverlo todo en `lang="es"` hace que
 * un lector de pantalla pronuncie inglés con fonética española.
 */
export function Cita({ texto }: { texto: string }) {
  // Heurística deliberadamente conservadora: sólo marca inglés cuando el
  // texto no tiene ni un carácter del español y sí palabras funcionales
  // inglesas frecuentes. Ante la duda, se queda en español.
  const ingles =
    !/[áéíóúñü¿¡]/i.test(texto) &&
    /\b(the|and|with|your|for|from|you|can|are|order|pay|free)\b/i.test(texto);
  return <q lang={ingles ? "en" : "es"}>{texto}</q>;
}
