import type { Metadata } from "next";
import Link from "next/link";
import { getLocale, getTranslations } from "next-intl/server";
import { FinalCta } from "@/components/landing/FinalCta";
import { SiteFooter } from "@/components/landing/SiteFooter";
import { SiteHeader } from "@/components/landing/SiteHeader";
import { IndiceDeFuentes } from "@/components/comparativa/Fuentes";
import {
  COMPARATIVA_FUENTES_PATH,
  COMPARATIVA_PATH,
  ESTUDIO,
} from "@/content/competencia";
import type { Locale } from "@/i18n/config";

export const dynamic = "force-dynamic";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("comparativa.sources");
  return {
    title: t("title"),
    description: t("metaDescription"),
    alternates: { canonical: COMPARATIVA_FUENTES_PATH },
    robots: ESTUDIO.verificado ? { index: true, follow: true } : { index: false, follow: true },
  };
}

/**
 * mesapay.co/comparativa/fuentes — el índice completo de fuentes del
 * estudio, con un ancla permanente por fuente (`#fuente-12`) a la que
 * apuntan las referencias numeradas del PDF.
 */
export default async function FuentesPage() {
  const locale = (await getLocale()) as Locale;
  const t = await getTranslations("comparativa.sources");
  return (
    <div className="flex flex-1 flex-col bg-bone text-ink">
      <SiteHeader homeAnchors />
      <main className="flex-1">
        <IndiceDeFuentes locale={locale} />
        <div className="mx-auto max-w-6xl px-4 pb-14 sm:px-6 lg:px-8">
          <Link
            href={COMPARATIVA_PATH}
            className="text-[15px] text-ink underline decoration-hairline-2 underline-offset-4 hover:decoration-ink"
          >
            {t("backToStudy")}
          </Link>
        </div>
        <FinalCta />
      </main>
      <SiteFooter />
    </div>
  );
}
