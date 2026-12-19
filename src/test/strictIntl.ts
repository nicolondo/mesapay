// Traducciones REALES del catálogo para las pruebas de exportación: una
// clave que no existe en `messages/<idioma>.json` hace fallar la prueba en
// vez de imprimirse tal cual («opErp.csvAccountName») en el archivo.
//
//   vi.mock("next-intl/server", async () => (await import("@/test/strictIntl")).strictIntlServer());
import { createTranslator } from "next-intl";
import es from "../../messages/es.json";
import en from "../../messages/en.json";
import pt from "../../messages/pt.json";

export const CATALOGS = { es, en, pt } as const;
export type CatalogLocale = keyof typeof CATALOGS;

export type StrictT = ((key: string, values?: Record<string, string | number | Date>) => string) & {
  has: (key: string) => boolean;
};

/** Traductor de un namespace que FALLA ante una clave o un valor que falte. */
export function strictT(namespace: string, locale: CatalogLocale = "es"): StrictT {
  const messages = CATALOGS[locale] as unknown as Record<string, unknown>;
  if (!(namespace in messages)) throw new Error(`i18n: no existe el namespace ${locale}.${namespace}`);
  const t = createTranslator({
    locale,
    messages: messages as never,
    namespace: namespace as never,
    onError: (error) => {
      throw new Error(`i18n ${locale}.${namespace}: ${error.message}`);
    },
  }) as unknown as (key: string, values?: Record<string, unknown>) => string;
  const ns = messages[namespace] as Record<string, unknown>;
  const fn = ((key: string, values?: Record<string, string | number | Date>) => t(key, values)) as StrictT;
  fn.has = (key: string) => key in ns;
  return fn;
}

/** Doble de `next-intl/server` con el catálogo real (español por defecto). */
export function strictIntlServer(locale: CatalogLocale = "es") {
  return {
    getLocale: async () => locale,
    getTranslations: async (namespace: string) => strictT(namespace, locale),
  };
}

/** ¿Hay en el texto algo con pinta de clave sin traducir («opErp.algo», «accountingExport.x»)? */
export function keyLikeStrings(text: string): string[] {
  return [...new Set(text.match(/\b(?:op[A-Z]\w*|accountingExport|landing|common)\.[A-Za-z_]\w*/g) ?? [])];
}
