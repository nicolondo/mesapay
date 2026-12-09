import { getTranslations } from "next-intl/server";
import type { Locale } from "@/i18n/config";
import { formatMoney, formatNumber, formatPercent } from "@/lib/format";
import { COMPARATIVA_CONTACT_EMAIL, ESTUDIO, copToCents } from "@/content/competencia";
import { fecha as fechaLarga } from "./fecha";
import { SECCION } from "./secciones";
import {
  Evidencia,
  FuenteLink,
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
 * Metodología, supuestos y límites.
 *
 * Es la sección que sostiene a las otras tres: los perfiles con los que se
 * calculó todo, las tasas de conversión, qué entra y qué no en el costo, los
 * límites del estudio, lo que falta verificar (los ids los trae el JSON y el
 * texto los catálogos) y los proveedores que se revisaron y quedaron fuera.
 */
export async function Metodologia({ locale }: { locale: Locale }) {
  const t = await getTranslations("comparativa");
  const corte = fechaLarga(ESTUDIO.fechaCorte, locale);

  return (
    <section className={section}>
      <div className={container}>
        <SectionHead id={SECCION.metodologia} eyebrow={t("method.eyebrow")} title={t("method.title")} />

        <div className="mt-10 grid gap-x-12 gap-y-12 lg:grid-cols-2">
          <div>
            <h3 className={h3}>{t("method.rules.title")}</h3>
            <ol className="mt-4 space-y-3">
              {(["one", "two", "three", "four", "five", "six"] as const).map((k, i) => (
                <li key={k} className="flex gap-3 text-[15px] leading-relaxed text-ink-3">
                  <span className={`${code} shrink-0 pt-1 text-muted-2`}>{formatNumber(i + 1, { locale })}</span>
                  <span>{t(`method.rules.${k}`)}</span>
                </li>
              ))}
            </ol>
          </div>

          <div>
            <h3 className={h3}>{t("method.limits.title")}</h3>
            <ul className="mt-4 space-y-2.5">
              {(["one", "two", "three", "four", "five", "six"] as const).map((k) => (
                <li key={k} className="flex gap-2.5 text-[15px] leading-relaxed text-ink-3">
                  <span aria-hidden className="shrink-0 pt-2 text-muted-2">
                    {"—"}
                  </span>
                  <span>{t(`method.limits.${k}`, { fecha: corte })}</span>
                </li>
              ))}
            </ul>
          </div>
        </div>

        <div className="mt-14">
          <h3 className={h3}>{t("method.profiles.title")}</h3>
          <p className={`${prose} mt-3`}>{t("method.profiles.intro")}</p>
          <TableScroll label={t("method.profiles.caption")}>
            <table className={table}>
              <caption className={caption}>{t("method.profiles.caption")}</caption>
              <thead>
                <tr>
                  <th scope="col" className={`${th} sticky left-0 z-10 min-w-[9rem] cmp-sticky text-left`}>
                    {t("method.profiles.colProfile")}
                  </th>
                  {(
                    [
                      "colSites",
                      "colTables",
                      "colRegisters",
                      "colUsers",
                      "colKds",
                      "colSales",
                      "colTx",
                      "colDigital",
                    ] as const
                  ).map((c) => (
                    <th key={c} scope="col" className={`${th} text-right`}>
                      {t(`method.profiles.${c}`)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {ESTUDIO.perfiles.map((p) => (
                  <tr key={p.id}>
                    <th scope="row" className={`${td} sticky left-0 z-10 cmp-sticky bg-bone font-normal`}>
                      <span className={`${code} mr-2 text-muted`}>{p.id}</span>
                      {t(`method.profiles.names.${p.id}`)}
                    </th>
                    {[p.sedes, p.mesas, p.cajas, p.usuarios, p.kds].map((v, i) => (
                      <td key={i} className={`${td} text-right font-mono tabular`}>
                        {formatNumber(v, { locale })}
                      </td>
                    ))}
                    <td className={`${td} text-right font-mono tabular`}>
                      {formatMoney(copToCents(p.ventasMesCop), { currency: "COP", locale })}
                    </td>
                    <td className={`${td} text-right font-mono tabular`}>
                      {formatNumber(p.transaccionesMes, { locale })}
                    </td>
                    <td className={`${td} text-right font-mono tabular`}>
                      {formatPercent(p.porcentajeDigital / 100, { locale })}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </TableScroll>
          <p className="mt-3 max-w-[72ch] text-[13.5px] leading-relaxed text-muted">
            {t("method.profiles.note")}
          </p>
        </div>

        <Cobertura locale={locale} />

        <div className="mt-14 grid gap-x-12 gap-y-12 lg:grid-cols-2">
          <div>
            <h3 className={h3}>{t("method.rates.title")}</h3>
            <p className={`${prose} mt-3`}>{t("method.rates.intro", { fecha: corte })}</p>
            <dl className="mt-4 divide-y divide-hairline border-y border-hairline">
              {ESTUDIO.tasas.map((tasa) => (
                <div key={tasa.clave} className="flex items-baseline justify-between gap-4 py-2.5">
                  <dt className="text-[14.5px] text-ink-3">{t(`method.rates.${tasa.clave}`)}</dt>
                  <dd className="font-mono tabular text-[14px] text-ink">
                    <FuenteLink url={tasa.url} label={t(`method.rates.${tasa.clave}`)}>
                      {t("method.rates.value", { valor: formatNumber(tasa.valor, { locale, maximumFractionDigits: 2 }) })}
                    </FuenteLink>
                  </dd>
                </div>
              ))}
            </dl>
          </div>

          <div>
            <h3 className={h3}>{t("method.pending.title")}</h3>
            <p className={`${prose} mt-3`}>{t("method.pending.intro")}</p>
            <ul className="mt-4 space-y-2.5">
              {ESTUDIO.pendientes.map((id) => (
                <li key={id} className="flex gap-2.5 text-[15px] leading-relaxed text-ink-3">
                  <span aria-hidden className="shrink-0 pt-2 text-muted-2">
                    {"—"}
                  </span>
                  <span>{t(`method.pendientes.${id}`)}</span>
                </li>
              ))}
            </ul>
          </div>

          {ESTUDIO.descartados.length ? (
            <div>
              <h3 className={h3}>{t("method.discarded.title")}</h3>
              <p className={`${prose} mt-3`}>{t("method.discarded.intro")}</p>
              <dl className="mt-4 space-y-3">
                {ESTUDIO.descartados.map((d) => (
                  <div key={d.nombre}>
                    <dt className="text-[14.5px] font-medium text-ink">
                      <Evidencia>{d.nombre}</Evidencia>
                    </dt>
                    <dd className="text-[14px] leading-relaxed text-muted">
                      <Evidencia>{d.motivo}</Evidencia>
                    </dd>
                  </div>
                ))}
              </dl>
            </div>
          ) : null}
        </div>

        <div className="mt-14 border-t border-hairline pt-8">
          <p className="max-w-[72ch] text-[14px] leading-relaxed text-muted">
            {t("method.trademarks")}
          </p>
          <p className="mt-2 max-w-[72ch] text-[14px] leading-relaxed text-muted">
            {t("method.priceWarning", { fecha: corte })}
          </p>
          <div className="mt-8">
            <h3 className={h3}>{t("method.correction.title")}</h3>
            <p className={`${prose} mt-2`}>
              {t.rich("method.correction.body", {
                email: () => (
                  <a
                    href={`mailto:${COMPARATIVA_CONTACT_EMAIL}`}
                    className="font-medium text-ink underline decoration-hairline-2 underline-offset-4 hover:decoration-ink"
                  >
                    {COMPARATIVA_CONTACT_EMAIL}
                  </a>
                ),
              })}
            </p>
          </div>
        </div>
      </div>
    </section>
  );
}

/**
 * Cuánto de la matriz quedó sostenido por una fuente pública. Describe el
 * trabajo hecho, no a los proveedores: una celda sin documentación no dice
 * nada sobre el producto, sólo sobre lo que no encontramos publicado.
 */
async function Cobertura({ locale }: { locale: Locale }) {
  const t = await getTranslations("comparativa.method.coverage");
  const { celdasWeb, coberturaBloques } = ESTUDIO.resumen;
  const acreditadas = celdasWeb.total - celdasWeb.no_verificado;

  return (
    <div className="mt-14">
      <h3 className={h3}>{t("title")}</h3>
      <p className={`${prose} mt-3`}>{t("intro")}</p>
      <p className="mt-2 text-[15px] text-ink-3">
        {t("total", {
          acreditadas: formatNumber(acreditadas, { locale }),
          celdas: formatNumber(celdasWeb.total, { locale }),
          porcentaje: formatPercent(acreditadas / Math.max(celdasWeb.total, 1), { locale }),
        })}
      </p>
      {/* 417 px en un contenedor de 358: se desplaza como las demás tablas
          del estudio, con nombre accesible y foco de teclado. */}
      <TableScroll label={t("caption")}>
        <table className={table}>
          <caption className={caption}>{t("caption")}</caption>
          <thead>
            <tr>
              <th scope="col" className={`${th} text-left`}>
                {t("colBlock")}
              </th>
              <th scope="col" className={`${th} text-right`}>
                {t("colAccredited")}
              </th>
              <th scope="col" className={`${th} text-right`}>
                {t("colUnverified")}
              </th>
            </tr>
          </thead>
          <tbody>
            {coberturaBloques.map((b) => (
              <FilaCobertura key={b.bloque} cobertura={b} locale={locale} />
            ))}
          </tbody>
        </table>
      </TableScroll>
    </div>
  );
}

async function FilaCobertura({
  cobertura,
  locale,
}: {
  cobertura: (typeof ESTUDIO.resumen.coberturaBloques)[number];
  locale: Locale;
}) {
  const tb = await getTranslations("comparativa.bloques");
  return (
    <tr>
      <th scope="row" className={`${td} font-normal`}>
        <span className={`${code} mr-2 text-muted`}>{cobertura.bloque}</span>
        {tb(cobertura.bloque)}
      </th>
      <td className={`${td} text-right font-mono tabular`}>
        {formatNumber(cobertura.acreditadas, { locale })}
      </td>
      <td className={`${td} text-right font-mono tabular text-muted`}>
        {formatNumber(cobertura.noVerificadas, { locale })}
      </td>
    </tr>
  );
}
