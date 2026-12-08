import { getTranslations } from "next-intl/server";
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
} from "@/content/competencia";
import { SECCION } from "./secciones";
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

/**
 * La matriz de funciones, un bloque por tabla.
 *
 * Va TRANSPUESTA —proveedores en las filas, funciones del bloque en las
 * columnas— y no al revés. Con 25 proveedores, una tabla de 26 columnas es
 * ilegible a 390 px y obliga a rotar los encabezados; así cada tabla tiene
 * entre 4 y 9 columnas, los encabezados se leen horizontales, y la columna
 * del proveedor queda fija mientras el resto se desplaza.
 *
 * MESAPAY es una fila más, la primera, con sus «no» y sus «parcial» a la
 * vista. Cada celda de un competidor enlaza a la fuente donde se consultó y
 * lleva la evidencia en su nombre accesible; la de MESAPAY lleva su nota.
 */
export async function Matriz() {
  const t = await getTranslations("comparativa");
  const lista = competidoresWeb();
  const funciones = ESTUDIO.bloques.reduce((n, b) => n + b.funcionalidades.length, 0);

  return (
    <section className={section}>
      <div className={container}>
        <SectionHead id={SECCION.matriz} eyebrow={t("matrix.eyebrow")} title={t("matrix.title")}>
          <p className={prose}>
            {t("matrix.intro", { funcionalidades: funciones, competidores: lista.length })}
          </p>
          <p className="max-w-[62ch] text-[14px] leading-relaxed text-muted">
            {t("matrix.evidenceLanguage")}
          </p>
        </SectionHead>

        <Leyenda />

        <div className="mt-12 space-y-14">
          {ESTUDIO.bloques.map((b) => (
            <TablaBloque key={b.id} bloque={b} lista={lista} />
          ))}
        </div>

        <TextoLibre lista={lista} />
      </div>
    </section>
  );
}

async function Leyenda() {
  const t = await getTranslations("comparativa");
  return (
    <div className="mt-8 border-y border-hairline py-5">
      <p className={`${code} text-muted`}>{t("matrix.legendLabel")}</p>
      <dl className="mt-3 grid gap-x-8 gap-y-2.5 sm:grid-cols-2 lg:grid-cols-4">
        {VALORES.map((v) => (
          <div key={v} className="flex items-baseline gap-2.5">
            <dt className="flex shrink-0 items-baseline gap-1.5 text-[14px] font-medium text-ink">
              <span aria-hidden className="font-mono text-[15px] leading-none">
                {GLIFO[v]}
              </span>
              {t(`valores.${v}`)}
            </dt>
            <dd className="text-[13px] leading-snug text-muted">{t(`valores.${v}Help`)}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

async function TablaBloque({ bloque, lista }: { bloque: Bloque; lista: Competidor[] }) {
  const t = await getTranslations("comparativa");
  const funciones = celdasEnum(bloque);
  if (!funciones.length) return null;
  const titulo = t("matrix.caption", { bloque: bloque.id, nombre: t(`bloques.${bloque.id}`) });

  return (
    <article>
      <h3 className={h3}>
        <span className={`${code} mr-2 align-middle text-terracotta-2`}>{bloque.id}</span>
        {t(`bloques.${bloque.id}`)}
      </h3>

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
        <table className={table}>
          <caption className={caption}>{titulo}</caption>
          <thead>
            <tr>
              <th
                scope="col"
                className={`${th} sticky left-0 z-10 min-w-[11rem] border-r border-hairline-2 text-left sm:min-w-[14rem]`}
              >
                {t("software.colProvider")}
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
                className={`${td} sticky left-0 z-10 border-l-2 border-r border-terracotta-2 border-r-hairline-2 bg-cream font-medium`}
              >
                {"MESAPAY"}
              </th>
              {funciones.map((f) => {
                const cell = ESTUDIO.mesapay.funcionalidades[f.id];
                const valor = cell.valor;
                return (
                  <td key={f.id} className={`${td} text-center`}>
                    <span
                      title={cell.nota}
                      aria-label={t("matrix.cellLabelShort", {
                        proveedor: "MESAPAY",
                        funcionalidad: f.nombre,
                        valor: t(`valores.${valor}`),
                      })}
                    >
                      <ValorGlifo valor={valor} label={t(`valores.${valor}`)} />
                    </span>
                  </td>
                );
              })}
            </tr>
            {lista.map((c) => (
              <tr key={c.id}>
                <th scope="row" className={`${td} sticky left-0 z-10 border-r border-hairline-2 bg-bone font-normal`}>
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
                        title={cell.evidencia || undefined}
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
    </article>
  );
}

/**
 * Soporte, hardware, implementación y contrato (G10..G13): no son un sí o un
 * no, así que van como texto de cada proveedor, plegado por función.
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
        {funciones.map((f) => (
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
              {lista.map((c) => (
                <div key={c.id} className="pl-3">
                  <dt className="text-[13.5px] font-medium text-ink">
                    <FuenteLink url={c.funcionalidades[f.id].url} label={`${c.nombre} — ${f.nombre}`}>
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
        ))}
      </div>
    </div>
  );
}
