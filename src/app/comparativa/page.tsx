import type { Metadata } from "next";
import { getLocale, getTranslations } from "next-intl/server";
import { FinalCta } from "@/components/landing/FinalCta";
import { SiteFooter } from "@/components/landing/SiteFooter";
import { SiteHeader } from "@/components/landing/SiteHeader";
import { Afirmaciones } from "@/components/comparativa/Afirmaciones";
import { Comisiones } from "@/components/comparativa/Comisiones";
import { Ejemplos } from "@/components/comparativa/Ejemplos";
import { Encabezado } from "@/components/comparativa/Encabezado";
import { fecha as fechaLarga } from "@/components/comparativa/fecha";
import { Fuentes } from "@/components/comparativa/Fuentes";
import { Matriz } from "@/components/comparativa/Matriz";
import { Metodologia } from "@/components/comparativa/Metodologia";
import { Precios } from "@/components/comparativa/Precios";
import { MATRIZ_PARAM, PERFIL_PARAM, SECCION } from "@/components/comparativa/secciones";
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
 * Reglas de contenido (es publicidad comparativa). Tras la verificación
 * independiente: los hallazgos salen de `afirmaciones.csv` y el estudio no
 * redacta conclusiones propias sobre un competidor; no se publica un «costo
 * total» por competidor, sino precios tal como están y ejemplos con sus
 * condiciones a la vista; a las comisiones no se les añade ningún impuesto;
 * un «no» de la matriz exige exclusión expresa de la fuente y «no
 * verificado» no es un «no»; las marcas de terceros van sólo como texto, sin
 * logos ni colores ajenos; y no se publica ninguna cifra de MESAPAY que no
 * esté en su inventario.
 */
export default async function ComparativaPage({
  searchParams,
}: {
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}) {
  const locale = (await getLocale()) as Locale;
  const params = await searchParams;
  const perfil = resolvePerfil(params[PERFIL_PARAM]);
  const matrizCompleta = params[MATRIZ_PARAM] === "completa";
  const fechaCorte = fechaLarga(ESTUDIO.fechaCorte, locale);

  return (
    <div className="flex flex-1 flex-col bg-bone text-ink">
      <SiteHeader homeAnchors />
      <main id={SECCION.contenido} className="flex-1">
        <Encabezado fechaCorte={fechaCorte} />
        <Afirmaciones locale={locale} />
        <Precios locale={locale} />
        <Ejemplos perfil={perfil} completa={matrizCompleta} locale={locale} />
        <Comisiones locale={locale} />
        <Matriz completa={matrizCompleta} perfil={perfil} locale={locale} />
        <Metodologia locale={locale} />
        <Fuentes locale={locale} />
        <FinalCta />
      </main>
      <SiteFooter />
    </div>
  );
}
