import { getTranslations } from "next-intl/server";
import type { Locale } from "@/i18n/config";
import { formatPercent } from "@/lib/format";
import {
  ESTUDIO,
  type ProveedorComision,
  type ReporteComision,
  competidoresWeb,
  dominio,
  reportesComision,
  tarifasColombia,
} from "@/content/competencia";
import { fecha as fechaLarga } from "./fecha";
import { SECCION } from "./secciones";
import {
  Cita,
  Evidencia,
  EvidenciaConEnlace,
  SectionHead,
  TableScroll,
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
 * Comisiones de pago.
 *
 * Se publican TAL COMO las publica cada proveedor: el estudio no les añade
 * ningún impuesto. Lo que el proveedor declara sobre impuestos va en su
 * propia columna, con sus palabras.
 *
 * Las observaciones del reporte regulatorio son otra cosa y van aparte: son
 * la comisión promedio ponderada que una entidad reportó para un trimestre,
 * una red, un producto y un segmento. No se promedian entre sí, no se
 * ordenan como ranking y no se comparan con una tarifa comercial.
 */
export async function Comisiones({ locale }: { locale: Locale }) {
  const t = await getTranslations("comparativa.payments");
  const enWeb = new Set(competidoresWeb().map((c) => c.id));
  // Sólo canales ofrecidos en Colombia, y sólo comisiones de procesamiento:
  // un cargo del propio software sobre la venta se muestra con su precio,
  // no aquí, porque no lo cobra quien procesa el pago.
  const proveedores = ESTUDIO.comisiones.proveedores
    .filter((p) => enWeb.has(p.competidorId) && tarifasColombia(p).length > 0)
    .sort((a, b) => a.proveedor.localeCompare(b.proveedor, "es"));

  return (
    <section className={section}>
      <div className={container}>
        <SectionHead id={SECCION.comisiones} eyebrow={t("eyebrow")} title={t("title")}>
          <p className={prose}>{t("intro")}</p>
        </SectionHead>

        <div className="mt-10 space-y-12">
          {proveedores.map((p) => (
            <Proveedor key={p.competidorId} proveedor={p} locale={locale} />
          ))}
        </div>

        <Reportes locale={locale} />

        <ComisionMesapay locale={locale} />
        <p className="mt-8 max-w-[62ch] text-[14px] leading-relaxed text-muted">{t("taxes")}</p>
      </div>
    </section>
  );
}

async function Proveedor({
  proveedor,
  locale,
}: {
  proveedor: ProveedorComision;
  locale: Locale;
}) {
  const t = await getTranslations("comparativa.payments");
  const filas = tarifasColombia(proveedor);
  const citas = filas.filter((f) => f.citaTextual);
  const fuentes: Array<[string, string]> = [];
  for (const f of filas) {
    if (f.url && f.fecha && !fuentes.some(([u]) => u === f.url)) fuentes.push([f.url, f.fecha]);
  }
  const ivas = [...new Set(filas.map((f) => f.iva).filter(Boolean))];
  const plazos = [...new Set(filas.map((f) => f.plazoAbono).filter(Boolean))];
  const equipos = [...new Set(filas.map((f) => f.hardware).filter(Boolean))];
  const ivaUnico = ivas.length === 1 ? ivas[0] : null;
  const plazoUnico = plazos.length === 1 ? plazos[0] : null;
  const columnas = [
    ...(ivaUnico ? [] : ["vat" as const]),
    ...(plazoUnico ? [] : ["settlement" as const]),
  ];

  return (
    <article>
      <h3 className={h3}>{proveedor.proveedor}</h3>

      <dl className="mt-3 flex flex-wrap gap-x-8 gap-y-1 text-[13.5px]">
        {ivaUnico ? (
          <div className="max-w-[62ch]">
            <dt className="inline text-muted">{t("colVat")}: </dt>
            <dd className="inline text-ink-3">
              <EvidenciaConEnlace texto={ivaUnico} />
            </dd>
          </div>
        ) : null}
        {plazoUnico ? (
          <div>
            <dt className="inline text-muted">{t("colSettlement")}: </dt>
            <dd className="inline text-ink-3">
              <Evidencia>{plazoUnico}</Evidencia>
            </dd>
          </div>
        ) : null}
      </dl>
      {equipos.map((e) => (
        <p key={e} className="mt-1.5 max-w-[80ch] text-[13px] leading-relaxed text-muted">
          <Evidencia>{e}</Evidencia>
        </p>
      ))}

      <TableScroll label={t("caption", { proveedor: proveedor.proveedor })}>
        <table className={table}>
          <caption className={caption}>
            {t("caption", { proveedor: proveedor.proveedor })}
          </caption>
          <thead>
            <tr>
              <th scope="col" className={`${th} min-w-[13rem] text-left`}>
                {t("colMethod")}
              </th>
              <th scope="col" className={`${th} text-right`}>
                {t("colRate")}
              </th>
              <th scope="col" className={`${th} text-right`}>
                {t("colFixed")}
              </th>
              {columnas.includes("vat") ? (
                <th scope="col" className={`${th} text-left`}>
                  {t("colVat")}
                </th>
              ) : null}
              {columnas.includes("settlement") ? (
                <th scope="col" className={`${th} text-left`}>
                  {t("colSettlement")}
                </th>
              ) : null}
            </tr>
          </thead>
          <tbody>
            {filas.map((f, i) => (
              <tr key={i}>
                <th scope="row" className={`${td} font-normal`}>
                  {f.url ? (
                    <a
                      href={f.url}
                      target="_blank"
                      rel="noopener noreferrer nofollow"
                      className="cmp-src"
                    >
                      <Evidencia>{f.medio}</Evidencia>
                    </a>
                  ) : (
                    <Evidencia>{f.medio}</Evidencia>
                  )}
                  <span className="mt-0.5 block text-[12.5px] leading-snug text-muted">
                    <Evidencia>{f.canal}</Evidencia>
                  </span>
                </th>
                <td className={`${td} text-right font-mono tabular text-[13.5px]`}>
                  <Evidencia>{f.tasa}</Evidencia>
                </td>
                <td className={`${td} text-right font-mono tabular text-[13.5px]`}>
                  {/* Vacío = no hay dato aprobado. Un cero explícito sí es
                      una tarifa: «sin tarifa fija». */}
                  {f.fijo === "" ? (
                    <span className="text-muted">{t("noFixed")}</span>
                  ) : Number(f.fijo) === 0 ? (
                    <span className="text-muted">{t("zeroFixed")}</span>
                  ) : (
                    <Evidencia>
                      {f.fijo} {f.monedaFija}
                    </Evidencia>
                  )}
                </td>
                {columnas.includes("vat") ? (
                  <td className={`${td} text-[13px] text-ink-3`}>
                    <EvidenciaConEnlace texto={f.iva} />
                  </td>
                ) : null}
                {columnas.includes("settlement") ? (
                  <td className={`${td} text-[13px] text-ink-3`}>
                    <Evidencia>{f.plazoAbono}</Evidencia>
                  </td>
                ) : null}
              </tr>
            ))}
          </tbody>
        </table>
      </TableScroll>

      {/* Una tarifa la acredita SU página, no la primera del proveedor. */}
      <p className="mt-2 flex flex-wrap gap-x-4 text-[12.5px] text-muted">
        {fuentes.map(([url, fecha]) => (
          <a
            key={url}
            href={url}
            target="_blank"
            rel="noopener noreferrer nofollow"
            className="cmp-src underline"
          >
            {`${dominio(url)} · ${fechaLarga(fecha, locale)}`}
          </a>
        ))}
      </p>

      {/* La cita literal de cada tarifa, legible sin apuntar con el ratón:
          en el atributo `title` no existe para el teclado ni para el tacto. */}
      {citas.length ? (
        <details className="mt-3 border-t border-hairline pt-3">
          <summary className="cursor-pointer list-none text-[14px] text-ink underline decoration-hairline-2 underline-offset-4 hover:decoration-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink">
            {t("quotesTitle")}
          </summary>
          <ul className="mt-3 space-y-2">
            {citas.map((f, i) => (
              <li key={i} className="max-w-[80ch] text-[13.5px] leading-relaxed text-ink-3">
                <span className="text-muted">
                  <Evidencia>{f.medio}</Evidencia>
                  {" · "}
                  <Evidencia>{f.canal}</Evidencia>
                  {": "}
                </span>
                <Cita texto={f.citaTextual} />
              </li>
            ))}
          </ul>
        </details>
      ) : null}
    </article>
  );
}

/** Las observaciones del Excel de Credibanco, una por entidad. */
async function Reportes({ locale }: { locale: Locale }) {
  const t = await getTranslations("comparativa.payments.reports");
  const grupos = [
    ["bank", reportesComision("reporte de banco")] as const,
    ["aggregator", reportesComision("reporte de agregador")] as const,
  ].filter(([, filas]) => filas.length > 0);
  if (!grupos.length) return null;
  const primero = grupos[0][1][0];

  return (
    <div className="mt-14 border-t border-hairline pt-8">
      <h3 className={h3}>{t("title")}</h3>
      <p className={`${prose} mt-3`}>{t("intro")}</p>
      <p className="mt-2 max-w-[62ch] text-[13.5px] leading-relaxed text-muted">
        <Evidencia>
          {[primero.red, primero.producto, primero.segmento, primero.periodo, primero.metrica]
            .filter(Boolean)
            .join(" · ")}
        </Evidencia>
      </p>

      <div className="mt-6 space-y-10">
        {grupos.map(([clave, filas]) => {
          const notas = [...new Set(filas.map((r) => r.notas).filter(Boolean))];
          return (
          <div key={clave}>
            <p className={`${code} text-muted`}>{t(clave)}</p>
            {/* La nota técnica del grupo: qué mide el promedio y qué no se
                deduce de él. Si las filas no coinciden, se muestran todas. */}
            {notas.map((n) => (
              <p key={n} className="mt-1 max-w-[80ch] text-[13px] leading-relaxed text-muted">
                <Evidencia>{n}</Evidencia>
              </p>
            ))}
            <TableScroll label={t("caption", { segmento: primero.segmento, periodo: primero.periodo })}>
              <table className={table}>
                <caption className={caption}>
                  {t("caption", { segmento: primero.segmento, periodo: primero.periodo })}
                </caption>
                <thead>
                  <tr>
                    <th scope="col" className={`${th} min-w-[12rem] text-left`}>
                      {t("colEntity")}
                    </th>
                    <th scope="col" className={`${th} text-right`}>
                      {t("colCredit")}
                    </th>
                    <th scope="col" className={`${th} text-right`}>
                      {t("colDebit")}
                    </th>
                    <th scope="col" className={`${th} hidden text-left lg:table-cell`}>
                      {t("colContext")}
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {filas.map((r) => (
                    <FilaReporte key={`${r.entidad}-${r.hoja}-${r.celdasCredito}`} reporte={r} />
                  ))}
                </tbody>
              </table>
            </TableScroll>
          </div>
          );
        })}
      </div>
      <p className="mt-3 text-[12.5px] text-muted">
        {primero.url && primero.fecha ? (
          <a
            href={primero.url}
            target="_blank"
            rel="noopener noreferrer nofollow"
            className="cmp-src underline"
          >
            {`${dominio(primero.url)} · ${fechaLarga(primero.fecha, locale)}`}
          </a>
        ) : null}
      </p>
    </div>
  );
}

async function FilaReporte({ reporte }: { reporte: ReporteComision }) {
  const t = await getTranslations("comparativa.payments.reports");
  // Siempre tres posiciones: mínimo, máximo y promedio. Un hueco en la
  // tercera es «sin dato», no un valor repetido ni una posición menos.
  const trio = (x: { min: string; max: string; promedio: string }) =>
    [x.min, x.max, x.promedio].map((v) => v || t("noData")).join(" / ");
  return (
    <tr>
      <th scope="row" className={`${td} font-normal`}>
        <Evidencia>{reporte.entidad}</Evidencia>
        {reporte.bancoReportante && reporte.bancoReportante !== reporte.entidad ? (
          <span className="mt-0.5 block text-[12.5px] leading-snug text-muted">
            <Evidencia>{reporte.bancoReportante}</Evidencia>
          </span>
        ) : null}
      </th>
      <td className={`${td} text-right font-mono tabular text-[13px]`}>
        <Evidencia>{trio(reporte.credito)}</Evidencia>
      </td>
      <td className={`${td} text-right font-mono tabular text-[13px]`}>
        <Evidencia>{trio(reporte.debito)}</Evidencia>
      </td>
      <td className={`${td} hidden text-[12.5px] leading-snug text-muted lg:table-cell`}>
        <Evidencia>
          {t("sheet", {
            hoja: reporte.hoja,
            credito: reporte.celdasCredito,
            debito: reporte.celdasDebito,
          })}
        </Evidencia>
      </td>
    </tr>
  );
}

/**
 * La comisión que MESAPAY declara para su datáfono.
 *
 * No es una tarifa con fuente pública como las de arriba: la declara el
 * propio proveedor del estudio. Por eso va en su propio bloque, rotulada
 * como declaración y con su fecha, en lugar de mezclarse con las tarifas
 * publicadas. Lo que la declaración no especifica —IVA, cargo fijo, otras
 * franquicias, crédito o débito, plazo de abono— se nombra; no se rellena
 * ni se deduce de nada.
 */
/** «a, b, c ni d»: la lista de lo que una declaración no especifica. */
function enumerar(partes: string[], separador: string, ultimo: string): string {
  if (partes.length <= 1) return partes[0] ?? "";
  return `${partes.slice(0, -1).join(separador)}${ultimo}${partes[partes.length - 1]}`;
}

async function ComisionMesapay({ locale }: { locale: Locale }) {
  const t = await getTranslations("comparativa.payments");
  const declarada = ESTUDIO.mesapay.comisionPagos;

  return (
    <div className="mt-12 border-l-2 border-terracotta-2 bg-ivory px-4 py-4">
      <h3 className={h3}>{t("mesapayTitle")}</h3>
      {declarada ? (
        <>
          <p className={`${code} mt-2 text-terracotta-2`}>{t("declared")}</p>
          <p className="mt-2 text-[16px] text-ink">
            {t("mesapayRate", {
              // `formatPercent` pega el signo al número; el resto del
              // estudio escribe «2.65 %», así que este también.
              tasa: formatPercent(declarada.tasa / 100, {
                locale,
                maximumFractionDigits: 2,
              }).replace(/\s*%$/, " %"),
              franquicias: declarada.franquicias,
              canal: declarada.canal,
            })}
          </p>
          {declarada.pendientes.length ? (
            <p className="mt-2 max-w-[62ch] text-[14px] leading-relaxed text-ink-3">
              {t("mesapayPending", {
                conceptos: enumerar(
                  declarada.pendientes.map((k) => t(`pending.${k}`)),
                  t("pendingSeparator"),
                  t("pendingLast"),
                ),
              })}
            </p>
          ) : null}
          <p className="mt-2 text-[13px] text-muted">
            {t("declaredBy", {
              fecha: declarada.fecha ? fechaLarga(declarada.fecha, locale) : "",
            })}
          </p>
        </>
      ) : (
        <p className={`${prose} mt-2`}>{t("mesapay")}</p>
      )}
      <p className="mt-3 max-w-[62ch] text-[13.5px] leading-relaxed text-muted">
        {t("mesapayNoTotal")}
      </p>
    </div>
  );
}
