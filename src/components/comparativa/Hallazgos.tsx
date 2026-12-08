import { getTranslations } from "next-intl/server";
import type { Locale } from "@/i18n/config";
import { formatMoney, formatPercent } from "@/lib/format";
import { ESTUDIO, type PerfilId, copToCents } from "@/content/competencia";
import { SECCION } from "./secciones";
import {
  Evidencia,
  FuenteLink,
  SectionHead,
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
 * Lo que muestran los datos. Cada hallazgo es una lectura del JSON —los
 * conteos, los rangos y la brecha mayor los calcula
 * `scripts/build-competencia.mjs`—, así que sigue siendo cierto cuando
 * cambien los CSV. Sin adjetivos y sin exclusividades: sólo la cifra, de
 * dónde sale y con qué fecha.
 */
export async function Hallazgos({
  perfil,
  locale,
}: {
  perfil: PerfilId;
  locale: Locale;
}) {
  const t = await getTranslations("comparativa");
  const { resumen } = ESTUDIO;
  const cop = (pesos: number) => formatMoney(copToCents(pesos), { currency: "COP", locale });
  const rango = resumen.costosPorPerfil[perfil];
  const sw = rango.software;
  const pagos = rango.pagos;
  const brecha = resumen.brechaPortada;
  const celdas = resumen.celdasWeb;

  const hayRangos = sw.min !== null && sw.max !== null && pagos.min !== null && pagos.max !== null;
  // El titular se elige por los datos: sólo afirma que el procesamiento pesa
  // más cuando el piso de los pagos supera el techo del software.
  const pagosPesanMas = hayRangos && pagos.min! > sw.max!;

  return (
    <section className={section}>
      <div className={container}>
        <SectionHead id={SECCION.hallazgos} eyebrow={t("findings.eyebrow")} title={t("toc.findings")} />

        <div className="mt-10 grid gap-x-10 gap-y-10 lg:grid-cols-2">
          <article>
            <h3 className={h3}>{t("findings.coverPrice.title")}</h3>
            <p className={`${prose} mt-3`}>
              {t("findings.coverPrice.body", {
                perfil,
                calculables: sw.calculables,
                total: sw.calculables + sw.noCalculables,
                noCalculables: sw.noCalculables,
              })}
            </p>
            {brecha ? (
              <p className={`${prose} mt-3`}>
                <FuenteLink
                  url={brecha.url}
                  label={`${brecha.nombre} — ${brecha.plan}`}
                  className="underline"
                >
                  {t("findings.coverPrice.gap", {
                    portada: cop(brecha.portada),
                    piso: cop(brecha.piso),
                    nombre: brecha.nombre,
                    perfil: brecha.perfil,
                    plan: brecha.plan,
                  })}
                </FuenteLink>
              </p>
            ) : null}
          </article>

          {hayRangos ? (
            <article>
              <h3 className={h3}>
                {pagosPesanMas ? t("findings.payments.title") : t("findings.payments.titleAlt")}
              </h3>
              <p className={`${prose} mt-3`}>
                {t("findings.payments.body", {
                  perfil,
                  swMin: cop(sw.min!),
                  swMax: cop(sw.max!),
                  pagoMin: cop(pagos.min!),
                  pagoMax: cop(pagos.max!),
                })}
              </p>
              <p className="mt-3 max-w-[62ch] text-[14px] leading-relaxed text-muted">
                {t("findings.payments.note")}
              </p>
            </article>
          ) : null}

          <article>
            <h3 className={h3}>
              {t("findings.unverified.title", {
                porcentaje: formatPercent(celdas.no_verificado / celdas.total, { locale }),
              })}
            </h3>
            <p className={`${prose} mt-3`}>
              {t("findings.unverified.body", {
                noVerificado: celdas.no_verificado,
                total: celdas.total,
              })}
            </p>
            <p className="mt-3 max-w-[62ch] text-[14px] leading-relaxed text-muted">
              {t("findings.unverified.note")}
            </p>
          </article>

          <article>
            <h3 className={h3}>{t("findings.blocks.title")}</h3>
            <p className={`${prose} mt-3`}>{t("findings.blocks.body")}</p>
            <table className={`${table} mt-5`}>
              <caption className={caption}>{t("findings.blocks.caption")}</caption>
              <thead>
                <tr>
                  <th scope="col" className={`${th} text-left`}>
                    {t("findings.blocks.colBlock")}
                  </th>
                  {(["pos", "qr", "pagos"] as const).map((g) => (
                    <th key={g} scope="col" className={`${th} text-right`}>
                      {t(`findings.blocks.col${g === "pos" ? "Pos" : g === "qr" ? "Qr" : "Pagos"}`, {
                        n: resumen.coberturaBloques[0]?.porGrupo[g].competidores ?? 0,
                      })}
                    </th>
                  ))}
                  <th scope="col" className={`${th} text-right`}>
                    {t("findings.blocks.colMesapay")}
                  </th>
                </tr>
              </thead>
              <tbody>
                {resumen.coberturaBloques.map((b) => (
                  <tr key={b.bloque}>
                    <th scope="row" className={`${td} font-normal`}>
                      <span className={`${code} text-muted`}>{b.bloque}</span>{" "}
                      {t(`bloques.${b.bloque}`)}
                    </th>
                    {(["pos", "qr", "pagos"] as const).map((g) => (
                      <td key={g} className={`${td} text-right font-mono tabular text-[13px]`}>
                        {t("findings.blocks.cell", {
                          si: b.porGrupo[g].si,
                          celdas: b.porGrupo[g].celdas,
                        })}
                      </td>
                    ))}
                    <td className={`${td} text-right font-mono tabular text-[13px] text-ink`}>
                      {t("findings.blocks.cellMesapay", {
                        si: b.mesapaySi,
                        celdas: b.funcionalidades,
                      })}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </article>
        </div>

        {ESTUDIO.comisiones.excluidas.length ? (
          <div className="mt-12 max-w-[62ch] border-t border-hairline pt-5">
            <p className={`${code} text-muted`}>{t("payments.excludedTitle")}</p>
            {ESTUDIO.comisiones.excluidas.map((e) => (
              <p key={e.proveedor} className="mt-2 text-[14px] leading-relaxed text-ink-3">
                <Evidencia>{e.motivo}</Evidencia>
              </p>
            ))}
          </div>
        ) : null}
      </div>
    </section>
  );
}
