// Etiqueta visible del ORIGEN de un comprobante (manual, venta, gasto…) en
// el idioma del operador. Pura y sin base de datos: la usan la lista, su
// orden por «Origen» y la exportación, así todos dicen y ordenan lo mismo.

type Translator = { (key: string): string; has(key: string): boolean };

/** `t` = namespace `opComprobantes`, `tErp` = `opErp`. */
export function entrySourceLabeler(t: Translator, tErp: Translator): (source: string) => string {
  return (source) =>
    source === "manual"
      ? t("jSource_manual")
      : tErp.has(`jSource_${source}`)
        ? tErp(`jSource_${source}`)
        : source;
}
