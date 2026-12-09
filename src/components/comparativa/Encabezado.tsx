import { getLocale, getTranslations } from "next-intl/server";
import type { Locale } from "@/i18n/config";
import { formatNumber } from "@/lib/format";
import { IconArrowDown } from "@/components/landing/Icons";
import { btnPrimary } from "@/components/landing/links";
import { COMPARATIVA_PDF_PATH, ESTUDIO, competidoresWeb } from "@/content/competencia";
import { SECCION } from "./secciones";
import { Eyebrow, code, container, prose } from "./ui";

/**
 * Portada de la página: qué es, con qué fecha, cómo se hizo y el PDF.
 *
 * Mientras `estudio.verificado` sea false, el aviso de borrador va acá
 * arriba (y la página responde con noindex): nadie debería citar estas
 * cifras como definitivas antes de la verificación.
 */
export async function Encabezado({ fechaCorte }: { fechaCorte: string }) {
  const t = await getTranslations("comparativa");
  const locale = (await getLocale()) as Locale;

  return (
    <header className="border-b border-hairline bg-paper">
      <div className={`${container} py-14 sm:py-16 lg:py-20`}>
        <Eyebrow>{t("eyebrow")}</Eyebrow>
        <h1 className="mt-4 max-w-4xl font-display text-[38px] leading-[1.03] tracking-[-0.025em] text-balance sm:text-[54px] lg:text-[64px]">
          {t("title")}
        </h1>
        <p className={`${prose} mt-6 text-[17px]`}>
          {t("intro", { competidores: formatNumber(competidoresWeb().length, { locale }) })}
        </p>

        <dl className="mt-8 grid gap-x-8 gap-y-5 border-t border-hairline-2 pt-6 sm:grid-cols-[auto_1fr]">
          <dt className={`${code} text-muted sm:pt-0.5`}>{t("cutoff", { fecha: fechaCorte })}</dt>
          <dd className={`${prose} text-[15px]`}>{t("methodLine")}</dd>
        </dl>

        {ESTUDIO.provisional ? (
          <div className="mt-8 max-w-[62ch] border-l-2 border-hairline-2 bg-ivory px-4 py-3.5">
            <p className="text-[14px] font-medium text-ink">{t("provisional.title")}</p>
            <p className="mt-1 text-[14px] leading-relaxed text-ink-3">{t("provisional.body")}</p>
          </div>
        ) : null}
        {!ESTUDIO.verificado ? (
          <div className="mt-8 max-w-[62ch] border-l-2 border-terracotta-2 bg-ivory px-4 py-3.5">
            <p className="text-[14px] font-medium text-ink">{t("draft.title")}</p>
            <p className="mt-1 text-[14px] leading-relaxed text-ink-3">{t("draft.body")}</p>
          </div>
        ) : null}

        <div className="mt-9 flex flex-col gap-3 sm:flex-row sm:items-center">
          <a href={COMPARATIVA_PDF_PATH} download className={btnPrimary}>
            {t("downloadPdf")}
            <IconArrowDown size={18} />
          </a>
          <p className="text-[13.5px] text-muted">{t("downloadPdfNote")}</p>
        </div>

        <nav aria-label={t("toc.label")} className="mt-12 border-t border-hairline pt-6">
          <ul className="flex flex-wrap gap-x-6 gap-y-2 text-[14px]">
            {(
              [
                ["findings", SECCION.hallazgos],
                ["prices", SECCION.precios],
                ["examples", SECCION.ejemplos],
                ["payments", SECCION.comisiones],
                ["matrix", SECCION.matriz],
                ["method", SECCION.metodologia],
                ["sources", SECCION.fuentes],
              ] as const
            ).map(([key, id]) => (
              <li key={id}>
                <a
                  href={`#${id}`}
                  className="text-ink-3 decoration-hairline-2 underline-offset-4 transition-colors hover:text-ink hover:underline"
                >
                  {t(`toc.${key}`)}
                </a>
              </li>
            ))}
          </ul>
        </nav>
      </div>
    </header>
  );
}
