import { getTranslations } from "next-intl/server";
import type { Locale } from "@/i18n/config";
import { formatMoney } from "@/lib/format";
import {
  type PerfilId,
  type ProveedorComision,
  cifraCosto,
  comisionesPagos,
  copToCents,
} from "@/content/competencia";
import { fecha } from "./CostoSoftware";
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
  money,
  prose,
  section,
  table,
  td,
  th,
} from "./ui";

/**
 * Capa de cobro: lo que cobra quien procesa la tarjeta.
 *
 * Va aparte a propósito y se dice en el texto: no se suma al costo del
 * software, porque el restaurante contrata un software y un procesador y
 * cualquier combinación es posible.
 *
 * El IVA y el plazo de abono se muestran una sola vez por proveedor cuando
 * todas sus filas coinciden, y como columnas cuando difieren: la tabla no
 * repite el mismo dato quince veces ni lo esconde cuando cambia.
 */
export async function Comisiones({ perfil, locale }: { perfil: PerfilId; locale: Locale }) {
  const t = await getTranslations("comparativa");
  const proveedores = comisionesPagos();

  return (
    <section className={section}>
      <div className={container}>
        <SectionHead id={SECCION.comisiones} eyebrow={t("payments.eyebrow")} title={t("payments.title")}>
          <p className={prose}>{t("payments.intro")}</p>
        </SectionHead>

        <div className="mt-10 space-y-12">
          {proveedores.map((p) => (
            <Proveedor key={p.competidorId} proveedor={p} perfil={perfil} locale={locale} />
          ))}

          <div className="border-t border-hairline pt-5">
            <h3 className={h3}>{t("payments.mesapayTitle")}</h3>
            <p className={`${prose} mt-2`}>{t("payments.mesapay")}</p>
          </div>
        </div>
      </div>
    </section>
  );
}

async function Proveedor({
  proveedor,
  perfil,
  locale,
}: {
  proveedor: ProveedorComision;
  perfil: PerfilId;
  locale: Locale;
}) {
  const t = await getTranslations("comparativa.payments");
  const costo = proveedor.costos[perfil];
  const cifra = cifraCosto(costo);
  const cerrado = !!costo?.calculable && costo.total !== null;

  const ivas = [...new Set(proveedor.filas.map((f) => f.iva))];
  const plazos = [...new Set(proveedor.filas.map((f) => f.plazoAbono))];
  const ivaUnico = ivas.length === 1 ? ivas[0] : null;
  const plazoUnico = plazos.length === 1 ? plazos[0] : null;
  const columnas = [
    ...(ivaUnico ? [] : ["vat" as const]),
    ...(plazoUnico ? [] : ["settlement" as const]),
  ];

  return (
    <article>
      <div className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-2">
        <h3 className={h3}>{proveedor.proveedor}</h3>
        {cifra !== null ? (
          <p className="text-right">
            <span className={`${code} block text-muted`}>{t("colCost", { perfil })}</span>
            <span className={`${money} mt-1 block text-[17px] text-ink`}>
              {cerrado
                ? formatMoney(copToCents(cifra), { currency: "COP", locale })
                : `≈ ${formatMoney(copToCents(cifra), { currency: "COP", locale })}`}
            </span>
          </p>
        ) : null}
      </div>

      {(ivaUnico || plazoUnico) ? (
        <dl className="mt-3 flex flex-wrap gap-x-8 gap-y-1 text-[13.5px]">
          {ivaUnico ? (
            <div>
              <dt className="inline text-muted">{t("colVat")}: </dt>
              <dd className="inline text-ink-3">
                <Evidencia>{ivaUnico}</Evidencia>
              </dd>
            </div>
          ) : null}
          {plazoUnico ? (
            <div>
              <dt className="inline text-muted">{t("colSettlement")}: </dt>
              <dd className="inline text-ink-3">
                <Evidencia>{plazoUnico}</Evidencia>
              </dd>
            </div>
          ) : null}
        </dl>
      ) : null}

      {costo?.desglose ? (
        <p className="mt-3 max-w-[70ch] text-[13.5px] leading-relaxed text-muted">
          <Evidencia>{costo.desglose}</Evidencia>
        </p>
      ) : null}
      {!cerrado && costo?.motivoNoCalculable ? (
        <p className="mt-1.5 max-w-[70ch] text-[13.5px] leading-relaxed text-ink-3">
          <Evidencia>{costo.motivoNoCalculable}</Evidencia>
        </p>
      ) : null}

      <TableScroll label={t("caption", { perfil })}>
        <table className={table}>
          <caption className={caption}>{t("caption", { perfil })}</caption>
          <thead>
            <tr>
              <th scope="col" className={`${th} min-w-[13rem] text-left`}>
                {t("colMethod")}
              </th>
              <th scope="col" className={`${th} text-right`}>
                {t("colRate")}
              </th>
              <th scope="col" className={`${th} text-right`}>
                {t("colFixed")}
              </th>
              {columnas.includes("vat") ? (
                <th scope="col" className={`${th} text-left`}>
                  {t("colVat")}
                </th>
              ) : null}
              {columnas.includes("settlement") ? (
                <th scope="col" className={`${th} text-left`}>
                  {t("colSettlement")}
                </th>
              ) : null}
            </tr>
          </thead>
          <tbody>
            {proveedor.filas.map((f, i) => (
              <tr key={i}>
                <th scope="row" className={`${td} font-normal`}>
                  <FuenteLink
                    url={f.url}
                    label={`${proveedor.proveedor} — ${f.medio}`}
                    title={f.citaTextual || undefined}
                  >
                    <Evidencia>{f.medio}</Evidencia>
                  </FuenteLink>
                  <span className="mt-0.5 block text-[12.5px] leading-snug text-muted">
                    <Evidencia>{f.canal}</Evidencia>
                  </span>
                  {f.fecha ? (
                    <span className="mt-0.5 block text-[12px] text-muted-2">
                      {fecha(f.fecha, locale)}
                    </span>
                  ) : null}
                </th>
                <td className={`${td} text-right font-mono tabular text-[13.5px]`}>
                  <Evidencia>{f.tasa}</Evidencia>
                </td>
                <td className={`${td} text-right font-mono tabular text-[13.5px]`}>
                  {f.fijo === "0" || f.fijo === "" ? (
                    <span className="text-muted">{t("none")}</span>
                  ) : (
                    <Evidencia>
                      {f.fijo} {f.monedaFija}
                    </Evidencia>
                  )}
                </td>
                {columnas.includes("vat") ? (
                  <td className={`${td} text-[13px] text-ink-3`}>
                    <Evidencia>{f.iva}</Evidencia>
                  </td>
                ) : null}
                {columnas.includes("settlement") ? (
                  <td className={`${td} text-[13px] text-ink-3`}>
                    <Evidencia>{f.plazoAbono}</Evidencia>
                  </td>
                ) : null}
              </tr>
            ))}
          </tbody>
        </table>
      </TableScroll>
    </article>
  );
}
