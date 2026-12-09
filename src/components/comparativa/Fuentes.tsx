import { getTranslations } from "next-intl/server";
import type { Locale } from "@/i18n/config";
import { formatNumber } from "@/lib/format";
import { COMPARATIVA_FUENTES_PATH, ESTUDIO } from "@/content/competencia";
import { fecha as fechaLarga } from "./fecha";
import { SECCION } from "./secciones";
import {
  SectionHead,
  caption,
  code,
  container,
  prose,
  section,
  table,
  td,
  th,
} from "./ui";

/**
 * Resumen de fuentes en la página del estudio. El índice completo —159
 * páginas con su fecha— vive en su propia ruta: en la página principal
 * pesaba decenas de kilobytes que casi nadie lee de corrido, y allí tiene
 * anclas permanentes (`#fuente-12`) a las que puede apuntar el PDF.
 */
export async function Fuentes({ locale }: { locale: Locale }) {
  const t = await getTranslations("comparativa.sources");
  const corte = fechaLarga(ESTUDIO.fechaCorte, locale);

  return (
    <section className={section}>
      <div className={container}>
        <SectionHead id={SECCION.fuentes} eyebrow={t("eyebrow")} title={t("title")}>
          <p className={prose}>
            {t("intro", { total: formatNumber(ESTUDIO.fuentes.length, { locale }), fecha: corte })}
          </p>
        </SectionHead>
        <p className="mt-6">
          <a
            href={COMPARATIVA_FUENTES_PATH}
            className="inline-flex min-h-11 items-center rounded-[var(--radius-btn)] border border-hairline-2 bg-ivory px-4 text-[14px] text-ink transition-colors hover:border-ink/30 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink"
          >
            {t("openIndex")}
          </a>
        </p>
      </div>
    </section>
  );
}

/** El índice completo, en su propia ruta. */
export async function IndiceDeFuentes({ locale }: { locale: Locale }) {
  const t = await getTranslations("comparativa.sources");
  const corte = fechaLarga(ESTUDIO.fechaCorte, locale);

  return (
    <div className={`${container} py-14 sm:py-16`}>
      <h1 className="font-display text-[34px] leading-[1.06] tracking-[-0.02em] sm:text-[44px]">
        {t("title")}
      </h1>
      <p className={`${prose} mt-4`}>
        {t("intro", { total: formatNumber(ESTUDIO.fuentes.length, { locale }), fecha: corte })}
      </p>
      <div className="mt-8 overflow-x-auto">
        <table className={table}>
          <caption className={caption}>{t("caption")}</caption>
          <thead>
            <tr>
              <th scope="col" className={`${th} w-12 text-right`}>
                {t("colRef")}
              </th>
              <th scope="col" className={`${th} text-left`}>
                {t("colSource")}
              </th>
              <th scope="col" className={`${th} hidden text-left sm:table-cell`}>
                {t("colDate")}
              </th>
              <th scope="col" className={`${th} text-right`}>
                {t("colUses")}
              </th>
            </tr>
          </thead>
          <tbody>
            {ESTUDIO.fuentes.map((f) => (
              <tr key={f.url} id={`fuente-${f.ref}`} className="scroll-mt-24">
                <td className={`${td} text-right font-mono tabular text-[13px] text-muted`}>
                  {f.ref}
                </td>
                <th scope="row" className={`${td} font-normal`}>
                  <a
                    href={f.url}
                    target="_blank"
                    rel="noopener noreferrer nofollow"
                    className="cmp-src break-all text-[13.5px] text-ink underline"
                  >
                    {f.url.replace(/^https?:\/\//, "")}
                    <span className="sr-only"> ({t("openInNewTab")})</span>
                  </a>
                  {f.fecha ? (
                    <span className="mt-0.5 block text-[12.5px] text-muted sm:hidden">
                      {fechaLarga(f.fecha, locale)}
                    </span>
                  ) : null}
                </th>
                <td
                  className={`${td} hidden whitespace-nowrap text-[13.5px] text-muted sm:table-cell`}
                >
                  {f.fecha ? fechaLarga(f.fecha, locale) : null}
                </td>
                <td className={`${td} text-right font-mono tabular text-[13.5px] text-muted`}>
                  {formatNumber(f.usos, { locale })}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className={`${code} mt-8 text-muted`}>{t("backLabel")}</p>
    </div>
  );
}
