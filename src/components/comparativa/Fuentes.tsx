import { getTranslations } from "next-intl/server";
import type { Locale } from "@/i18n/config";
import { formatNumber } from "@/lib/format";
import { ESTUDIO } from "@/content/competencia";
import { fecha as fechaLarga } from "./CostoSoftware";
import { SECCION } from "./secciones";
import {
  SectionHead,
  caption,
  container,
  prose,
  section,
  table,
  td,
  th,
} from "./ui";

/**
 * La lista completa de fuentes, con la fecha de su última consulta y cuántos
 * datos del estudio sostiene cada una. Sale del JSON: no se mantiene a mano.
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

        <div className="mt-8 overflow-x-auto">
          <table className={table}>
            <caption className={caption}>{t("caption")}</caption>
            <thead>
              <tr>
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
                <tr key={f.url}>
                  <th scope="row" className={`${td} font-normal`}>
                    <a
                      href={f.url}
                      target="_blank"
                      rel="noopener noreferrer nofollow"
                      className="break-all text-[13.5px] text-ink underline decoration-hairline-2 underline-offset-2 hover:decoration-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink"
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
                  <td className={`${td} hidden whitespace-nowrap text-[13.5px] text-muted sm:table-cell`}>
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
      </div>
    </section>
  );
}
