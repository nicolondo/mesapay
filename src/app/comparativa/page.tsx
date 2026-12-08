import type { Metadata } from "next";
import { getLocale, getTranslations } from "next-intl/server";
import { FinalCta } from "@/components/landing/FinalCta";
import { SiteFooter } from "@/components/landing/SiteFooter";
import { SiteHeader } from "@/components/landing/SiteHeader";
import { Comisiones } from "@/components/comparativa/Comisiones";
import { CostoSoftware, fecha as fechaLarga } from "@/components/comparativa/CostoSoftware";
import { Encabezado } from "@/components/comparativa/Encabezado";
import { Fuentes } from "@/components/comparativa/Fuentes";
import { Hallazgos } from "@/components/comparativa/Hallazgos";
import { Matriz } from "@/components/comparativa/Matriz";
import { Metodologia } from "@/components/comparativa/Metodologia";
import { PERFIL_PARAM, SECCION } from "@/components/comparativa/secciones";
import { COMPARATIVA_PATH, ESTUDIO, resolvePerfil } from "@/content/competencia";
import type { Locale } from "@/i18n/config";

/** El perfil llega por `?perfil=` (request-time API): render por petición. */
export const dynamic = "force-dynamic";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("comparativa.meta");
  return {
    title: t("title"),
    description: t("description"),
    alternates: { canonical: COMPARATIVA_PATH },
    // Mientras el estudio esté en verificación no se indexa: nadie debería
    // llegar por búsqueda a cifras que todavía pueden cambiar.
    robots: ESTUDIO.verificado
      ? { index: true, follow: true }
      : { index: false, follow: true },
  };
}

/**
 * mesapay.co/comparativa — «Estudio de costos y funcionalidades de la
 * competencia». Pública, sin sesión y sin base de datos: todo sale de
 * `src/content/competencia/estudio.json`, que genera
 * `scripts/build-competencia.mjs` desde los CSV de la investigación.
 *
 * Server Component de punta a punta. El único control de la página —el
 * selector de perfil— son enlaces con `?perfil=`, así que funciona con el
 * JavaScript apagado y cada perfil tiene su propio enlace para compartir.
 *
 * Reglas de contenido (es publicidad comparativa): sólo hechos con cifra,
 * fuente y fecha; ningún adjetivo ni juicio sobre un competidor; ningún «no
 * tiene» sin fuente —si no hay evidencia es «no verificado»—; marcas de
 * terceros sólo como texto, sin logos ni colores ajenos; y ninguna cifra de
 * MESAPAY que no esté en su inventario.
 */
export default async function ComparativaPage({
  searchParams,
}: {
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}) {
  const locale = (await getLocale()) as Locale;
  const perfil = resolvePerfil((await searchParams)[PERFIL_PARAM]);
  const fechaCorte = fechaLarga(ESTUDIO.fechaCorte, locale);

  return (
    <div className="flex flex-1 flex-col bg-bone text-ink">
      <SiteHeader homeAnchors />
      <main id={SECCION.contenido} className="flex-1">
        <Encabezado fechaCorte={fechaCorte} />
        <Hallazgos perfil={perfil} locale={locale} />
        <CostoSoftware perfil={perfil} locale={locale} />
        <Comisiones perfil={perfil} locale={locale} />
        <Matriz />
        <Metodologia locale={locale} />
        <Fuentes locale={locale} />
        <FinalCta />
      </main>
      <SiteFooter />
    </div>
  );
}
