import { getTranslations } from "next-intl/server";
import type { Locale } from "@/i18n/config";
import {
  ESTUDIO,
  GLIFO,
  VALORES,
  type Bloque,
  type Competidor,
  type Valor,
  celdasEnum,
  celdasTexto,
  competidoresWeb,
  dominio,
  esDestacado,
  esPrioritaria,
} from "@/content/competencia";
import { fecha as fechaLarga } from "./fecha";
import { MATRIZ_PARAM, SECCION } from "./secciones";
import {
  Evidencia,
  FuenteLink,
  SectionHead,
  TableScroll,
  ValorGlifo,
  caption,
  code,
  container,
  h3,
  prose,
  section,
  table,
  td,
  th,
} from "./ui";

const acreditada = (valor: string) => valor !== "no_verificado" && valor !== "";

/**
 * La matriz de funcionalidades, un bloque por tabla.
 *
 * Va TRANSPUESTA —proveedores en las filas, funcionalidades en las
 * columnas—: con dos docenas de proveedores, una tabla de veintitantas
 * columnas es ilegible a 390 px y obliga a rotar los encabezados.
 *
 * La mayoría de las celdas está en «no verificado», y eso es un resultado
 * del estudio, no una carencia de los proveedores: significa que no se
 * encontró documentación pública que lo confirme o lo descarte. Por eso el
 * diseño (a) atenúa esas celdas y resalta las acreditadas, (b) dice en cada
 * bloque cuántas hay de cada clase, y (c) ofrece una vista «solo lo
 * acreditado» que deja únicamente las filas y columnas con evidencia. El
 * conmutador es un enlace: funciona sin JavaScript.
 */
export async function Matriz({ completa, locale }: { completa: boolean; locale: Locale }) {
  const t = await getTranslations("comparativa");
  const lista = competidoresWeb();
  const { destacada } = ESTUDIO.resumen;

  return (
    <section className={section}>
      <div className={container}>
        <SectionHead id={SECCION.matriz} eyebrow={t("matrix.eyebrow")} title={t("matrix.title")}>
          <p className={prose}>
            {t("matrix.intro", {
              funcionalidades: destacada.acreditadas,
              celdas: destacada.celdas,
              competidores: completa ? lista.length : destacada.competidores.length,
            })}
          </p>
          <p className="max-w-[62ch] text-[14px] leading-relaxed text-muted">
            {t("matrix.evidenceLanguage")}
          </p>
        </SectionHead>

        <Leyenda completa={completa} />

        <p className="mt-6 max-w-[72ch] text-[14px] leading-relaxed text-muted">
          {t("matrix.mesapayCaveat")}
        </p>

        <div className="mt-12 space-y-14">
          {ESTUDIO.bloques.map((b) => (
            <TablaBloque key={b.id} bloque={b} lista={lista} completa={completa} locale={locale} />
          ))}
        </div>

        <TextoLibre lista={lista} />
      </div>
    </section>
  );
}

async function Leyenda({ completa }: { completa: boolean }) {
  const t = await getTranslations("comparativa");
  const { destacada } = ESTUDIO.resumen;
  const total = ESTUDIO.bloques.reduce(
    (n, b) => n + b.funcionalidades.filter((f) => f.tipo === "enum").length,
    0,
  );
  return (
    <div className="mt-8 border-y border-hairline py-5">
      <p className={`${code} text-muted`}>{t("matrix.legendLabel")}</p>
      <dl className="mt-3 grid gap-x-8 gap-y-2.5 sm:grid-cols-2">
        {VALORES.map((v) => (
          <div key={v} className="flex items-baseline gap-2.5">
            <dt className="flex shrink-0 items-baseline gap-1.5 text-[14px] font-medium text-ink">
              <span aria-hidden className={`cmp-g cmp-g-${v}`}>
                {GLIFO[v]}
              </span>
              {t(`valores.${v}`)}
            </dt>
            <dd className="text-[13px] leading-snug text-muted">{t(`valores.${v}Help`)}</dd>
          </div>
        ))}
      </dl>
      <p className="mt-5">
        <a
          href={completa ? `#${SECCION.matriz}` : `?${MATRIZ_PARAM}=completa#${SECCION.matriz}`}
          className="inline-flex min-h-11 items-center rounded-[var(--radius-btn)] border border-hairline-2 bg-ivory px-4 text-[14px] text-ink transition-colors hover:border-ink/30 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink"
        >
          {completa ? t("matrix.allCells") : t("matrix.onlyAccredited")}
        </a>
      </p>
      <p className="mt-2 max-w-[72ch] text-[13.5px] leading-relaxed text-muted">
        {completa
          ? t("matrix.full", { total })
          : t("matrix.filtered", {
              funcionalidades: destacada.funcionalidades.length,
              competidores: destacada.competidores.length,
              umbral: destacada.umbral,
              total,
            })}
      </p>
    </div>
  );
}

async function TablaBloque({
  bloque,
  lista,
  completa,
  locale,
}: {
  bloque: Bloque;
  lista: Competidor[];
  completa: boolean;
  locale: Locale;
}) {
  const t = await getTranslations("comparativa");
  const todas = celdasEnum(bloque);
  // Vista destacada: las funcionalidades marcadas como prioritarias y los
  // competidores que llegan al umbral de celdas documentadas. Las dos cosas
  // salen del JSON (taxonomia.csv y meta.csv), no de una lista escrita aquí.
  const funciones = completa ? todas : todas.filter((f) => esPrioritaria(f.id));
  const proveedores = completa ? lista : lista.filter((c) => esDestacado(c.id));

  // La cobertura se cuenta sobre lo que la tabla muestra de verdad: en la
  // vista destacada son menos funcionalidades y menos proveedores, y un
  // conteo sobre el bloque entero no cuadraría con lo que se ve.
  const celdas = funciones.length * proveedores.length;
  const acreditadas = proveedores.reduce(
    (n, c) => n + funciones.filter((f) => acreditada(c.funcionalidades[f.id]?.valor ?? "")).length,
    0,
  );
  const titulo = t("matrix.caption", { bloque: bloque.id, nombre: t(`bloques.${bloque.id}`) });

  // Los matices de los «parcial» van debajo de la tabla, que es donde se leen.
  // Agrupados por funcionalidad: leer juntos todos los «parcial» de A3 dice
  // mucho más que leerlos repartidos por proveedor.
  const parciales = funciones.flatMap((f) =>
    proveedores
      .map((c) => ({ c, f, cell: c.funcionalidades[f.id] }))
      .filter((x) => x.cell?.valor === "parcial" && x.cell.alcance),
  );

  return (
    <article>
      <h3 className={h3}>
        <span className={`${code} mr-2 align-middle text-terracotta-2`}>{bloque.id}</span>
        {t(`bloques.${bloque.id}`)}
      </h3>
      {celdas ? (
        <p className="mt-2 text-[13.5px] text-muted">
          {t("matrix.coverage", {
            acreditadas,
            celdas,
            noVerificadas: celdas - acreditadas,
          })}
        </p>
      ) : null}

      {funciones.length === 0 ? (
        <p className={`${prose} mt-4`}>{t("matrix.emptyBlock")}</p>
      ) : (
        <>
          <dl className="mt-4 grid gap-x-8 gap-y-1.5 text-[13.5px] sm:grid-cols-2 lg:grid-cols-3">
            {funciones.map((f) => (
              <div key={f.id} className="flex gap-2">
                <dt className={`${code} shrink-0 pt-0.5 text-muted`}>{f.id}</dt>
                <dd className="text-ink-3">
                  <Evidencia>{f.nombre}</Evidencia>
                </dd>
              </div>
            ))}
          </dl>

          <TableScroll label={titulo} hint={t("matrix.scrollHint")}>
            <table className={`${table} lg:w-auto`}>
              <caption className={caption}>{titulo}</caption>
              <thead>
                <tr>
                  <th
                    scope="col"
                    className={`${th} sticky left-0 z-10 min-w-[11rem] cmp-sticky text-left sm:min-w-[14rem]`}
                  >
                    {t("examples.notCalculable.colProvider")}
                  </th>
                  {funciones.map((f) => (
                    <th key={f.id} scope="col" className={`${th} w-14 text-center`}>
                      <abbr title={f.nombre} className="no-underline">
                        {f.id}
                      </abbr>
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                <tr className="bg-cream/40">
                  <th
                    scope="row"
                    className={`${td} sticky left-0 z-10 border-l-2 border-terracotta-2 cmp-sticky bg-cream font-medium`}
                  >
                    {"MESAPAY"}
                  </th>
                  {funciones.map((f) => {
                    const cell = ESTUDIO.mesapay.funcionalidades[f.id];
                    return (
                      <td key={f.id} className={`${td} text-center`}>
                        <span
                          title={cell.nota}
                          aria-label={t("matrix.cellLabelShort", {
                            proveedor: "MESAPAY",
                            funcionalidad: f.nombre,
                            valor: t(`valores.${cell.valor}`),
                          })}
                        >
                          <ValorGlifo valor={cell.valor} label={t(`valores.${cell.valor}`)} />
                        </span>
                      </td>
                    );
                  })}
                </tr>
                {proveedores.map((c) => (
                  <tr key={c.id}>
                    <th
                      scope="row"
                      className={`${td} sticky left-0 z-10 cmp-sticky bg-bone font-normal`}
                    >
                      <FuenteLink url={c.urlOficial} label={c.nombre}>
                        {c.nombre}
                      </FuenteLink>
                    </th>
                    {funciones.map((f) => {
                      const cell = c.funcionalidades[f.id];
                      const valor = cell.valor as Valor;
                      return (
                        <td key={f.id} className={`${td} text-center`}>
                          <FuenteLink
                            url={cell.url}
                            label={t("matrix.cellLabelShort", {
                              proveedor: c.nombre,
                              funcionalidad: f.nombre,
                              valor: t(`valores.${valor}`),
                            })}
                            title={cell.citaTextual || cell.evidencia || undefined}
                          >
                            <ValorGlifo valor={valor} label={t(`valores.${valor}`)} />
                          </FuenteLink>
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </TableScroll>
        </>
      )}

      {parciales.length ? (
        <div className="mt-5">
          <p className={`${code} text-muted`}>{t("matrix.scopeTitle")}</p>
          <ul className="mt-2 space-y-1.5">
            {parciales.map(({ c, f, cell }) => (
              <li key={`${c.id}-${f.id}`} className="max-w-[80ch] text-[13.5px] leading-relaxed">
                <span className={`${code} mr-2 text-muted`}>{f.id}</span>
                <span className="font-medium text-ink">{c.nombre}</span>
                {": "}
                <span className="text-ink-3">
                  <Evidencia>{cell.alcance}</Evidencia>
                </span>
                {cell.url && cell.fecha ? (
                  <>
                    {" "}
                    <a
                      href={cell.url}
                      target="_blank"
                      rel="noopener noreferrer nofollow"
                      className="cmp-src text-[12.5px] text-muted underline"
                    >
                      {`${dominio(cell.url)} · ${fechaLarga(cell.fecha, locale)}`}
                    </a>
                  </>
                ) : null}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </article>
  );
}

/**
 * Soporte, hardware, implementación y contrato (G10..G13): no son un sí o un
 * no. Sólo se listan los proveedores con información aprobada para esa celda.
 */
async function TextoLibre({ lista }: { lista: Competidor[] }) {
  const t = await getTranslations("comparativa");
  const funciones = ESTUDIO.bloques.flatMap((b) => celdasTexto(b));
  if (!funciones.length) return null;

  return (
    <div className="mt-16 border-t border-hairline pt-8">
      <h3 className={h3}>{t("matrix.textTitle")}</h3>
      <p className={`${prose} mt-3`}>{t("matrix.textIntro")}</p>
      <div className="mt-6 divide-y divide-hairline border-y border-hairline">
        {funciones.map((f) => {
          const conDato = lista.filter((c) => acreditada(c.funcionalidades[f.id]?.valor ?? ""));
          return (
            <details key={f.id} className="py-3">
              <summary className="cursor-pointer list-none text-[15px] text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink">
                <span className={`${code} mr-2 text-muted`}>{f.id}</span>
                <Evidencia>{f.nombre}</Evidencia>
              </summary>
              <dl className="mt-3 space-y-3">
                <div className="border-l-2 border-terracotta-2 pl-3">
                  <dt className="text-[13.5px] font-medium text-ink">{"MESAPAY"}</dt>
                  <dd className="text-[13.5px] leading-relaxed text-ink-3">
                    <Evidencia>{ESTUDIO.mesapay.funcionalidades[f.id].nota}</Evidencia>
                  </dd>
                </div>
                {conDato.map((c) => (
                  <div key={c.id} className="pl-3">
                    <dt className="text-[13.5px] font-medium text-ink">
                      <FuenteLink
                        url={c.funcionalidades[f.id].url}
                        label={`${c.nombre} — ${f.nombre}`}
                      >
                        {c.nombre}
                      </FuenteLink>
                    </dt>
                    <dd className="text-[13.5px] leading-relaxed text-ink-3">
                      <Evidencia>{c.funcionalidades[f.id].valor}</Evidencia>
                    </dd>
                  </div>
                ))}
              </dl>
            </details>
          );
        })}
      </div>
    </div>
  );
}
