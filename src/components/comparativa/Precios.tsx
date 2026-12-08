import { getTranslations } from "next-intl/server";
import type { Locale } from "@/i18n/config";
import { formatMoney, formatNumber } from "@/lib/format";
import {
  type Competidor,
  type Plan,
  competidoresWeb,
  copToCents,
  dominio,
  montoConMoneda,
} from "@/content/competencia";
import { fecha as fechaLarga } from "./fecha";
import { SECCION } from "./secciones";
import {
  Evidencia,
  SectionHead,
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
 * Precios publicados, tal como los publica cada proveedor.
 *
 * No hay ranking ni orden por precio: dos planes no son comparables hasta
 * leer sus límites, y ordenarlos de más barato a más caro sería una
 * conclusión que el estudio no sostiene. El orden es alfabético.
 *
 * Una tarifa que el proveedor no publica se dice así; nunca se convierte en
 * cero ni se estima. Cuando la verificación dejó una condición junto al
 * importe, la condición va pegada al importe.
 */
export async function Precios({ locale }: { locale: Locale }) {
  const t = await getTranslations("comparativa.prices");
  const lista = competidoresWeb().filter((c) => c.planes.length > 0);

  return (
    <section className={section}>
      <div className={container}>
        <SectionHead id={SECCION.precios} eyebrow={t("eyebrow")} title={t("title")}>
          <p className={prose}>{t("intro")}</p>
          <p className="max-w-[62ch] text-[15px] leading-relaxed text-muted">{t("note")}</p>
        </SectionHead>

        <div className="mt-10 border-l-2 border-terracotta-2 bg-ivory px-4 py-3.5 lg:max-w-[62ch]">
          <p className="text-[14px] font-medium text-ink">{t("mesapay.title")}</p>
          <p className="mt-1 text-[14px] leading-relaxed text-ink-3">{t("mesapay.plan")}</p>
          <p className="mt-1 text-[14px] leading-relaxed text-muted">{t("mesapay.note")}</p>
        </div>

        <div className="mt-12 space-y-12">
          {lista.map((c) => (
            <FichaPrecios key={c.id} competidor={c} locale={locale} />
          ))}
        </div>

        <p className="mt-12 max-w-[62ch] border-t border-hairline pt-5 text-[14px] leading-relaxed text-muted">
          {t("taxes")}
        </p>
      </div>
    </section>
  );
}

async function FichaPrecios({
  competidor,
  locale,
}: {
  competidor: Competidor;
  locale: Locale;
}) {
  const t = await getTranslations("comparativa.prices");
  return (
    <article>
      <h3 className={h3}>
        {competidor.urlOficial ? (
          <a
            href={competidor.urlOficial}
            target="_blank"
            rel="noopener noreferrer nofollow"
            className="cmp-src"
          >
            {competidor.nombre}
          </a>
        ) : (
          competidor.nombre
        )}
      </h3>
      <div className="mt-3 overflow-x-auto">
        <table className={table}>
          <caption className={caption}>
            {t("caption", { proveedor: competidor.nombre })}
          </caption>
          <thead>
            <tr>
              <th scope="col" className={`${th} w-[34%] text-left`}>
                {t("colPlan")}
              </th>
              <th scope="col" className={`${th} w-[26%] text-right`}>
                {t("colPrice")}
              </th>
              <th scope="col" className={`${th} hidden text-left lg:table-cell`}>
                {t("colDetail")}
              </th>
            </tr>
          </thead>
          <tbody>
            {competidor.planes.map((p, i) => (
              <FilaPlan
                key={`${p.plan}-${i}`}
                plan={p}
                locale={locale}
                nombre={competidor.nombre}
              />
            ))}
          </tbody>
        </table>
      </div>
    </article>
  );
}

async function FilaPlan({
  plan,
  locale,
  nombre,
}: {
  plan: Plan;
  locale: Locale;
  nombre: string;
}) {
  const t = await getTranslations("comparativa.prices");
  const cop = plan.moneda === "COP" ? plan.precio : plan.precioCopEquiv;
  const esDesde = plan.tipoPrecio === "desde";
  const importe =
    plan.precio === null
      ? ""
      : montoConMoneda(plan.precio, plan.moneda || "COP", {
          money: (cents, currency) => formatMoney(cents, { currency, locale }),
          number: (v) => formatNumber(v, { locale }),
        });
  const detalle = (
    [
      ["includes", plan.incluye],
      ["limits", plan.limites],
      ["extras", plan.costosAparte],
      ["trial", plan.permanenciaPrueba],
    ] as const
  ).filter(([, v]) => v);

  return (
    <>
      <tr>
        <th scope="row" className={`${td} font-medium`}>
          <Evidencia>{plan.plan}</Evidencia>
          {plan.unidad ? (
            <span className="mt-1 block text-[13px] font-normal leading-snug text-muted">
              <Evidencia>{t("unit", { unidad: plan.unidad })}</Evidencia>
            </span>
          ) : null}
          {plan.tipoPrecio === "fuentes en conflicto" ? (
            <span className={`${code} mt-1 block text-terracotta-2`}>{t("conflict")}</span>
          ) : null}
          {plan.verificacion === "no_verificable" ? (
            <span className={`${code} mt-1 block text-muted`}>{t("unverifiable")}</span>
          ) : null}
          {plan.nivelFuente === "secundaria" ? (
            <span className={`${code} mt-1 block text-muted`}>{t("secondarySource")}</span>
          ) : null}
        </th>
        <td className={`${td} text-right`}>
          {plan.precio === null ? (
            <span className="text-[13.5px] text-muted">
              {plan.precioTexto ? <Evidencia>{plan.precioTexto}</Evidencia> : t("noPrice")}
            </span>
          ) : (
            <>
              <span className={`${money} block text-ink`}>
                {esDesde ? t("from", { monto: importe }) : importe}
              </span>
              {plan.periodo ? (
                <span className="mt-1 block text-[12.5px] leading-snug text-muted">
                  <Evidencia>{plan.periodo}</Evidencia>
                </span>
              ) : null}
              {cop !== null && plan.moneda !== "COP" ? (
                <span className="mt-1 block text-[12.5px] text-muted">
                  {formatMoney(copToCents(cop), { currency: "COP", locale })} COP
                </span>
              ) : null}
            </>
          )}
        </td>
        <td className={`${td} hidden text-[13px] leading-relaxed lg:table-cell`}>
          <Detalle detalle={detalle} />
        </td>
      </tr>
      <tr>
        <td colSpan={3} className="border-b border-hairline px-3 pb-4">
          <div className="lg:hidden">
            <Detalle detalle={detalle} />
          </div>
          {plan.notaVerificacion ? (
            <p className="mt-2 max-w-[80ch] text-[13.5px] leading-relaxed text-ink-3">
              <Evidencia>{t("condition", { texto: plan.notaVerificacion })}</Evidencia>
            </p>
          ) : null}
          {plan.citaTextual ? (
            <p className="mt-2 max-w-[80ch] text-[13px] italic leading-relaxed text-muted">
              <Evidencia>{`«${plan.citaTextual}»`}</Evidencia>
            </p>
          ) : null}
          <p className="mt-2 text-[12.5px] text-muted">
            {plan.ivaIncluido ? (
              <>
                <Evidencia>{t("vat", { estado: plan.ivaIncluido })}</Evidencia>
                {" · "}
              </>
            ) : null}
            {plan.url && plan.fecha ? (
              <a
                href={plan.url}
                target="_blank"
                rel="noopener noreferrer nofollow"
                aria-label={`${nombre} — ${plan.plan}`}
                className="cmp-src underline"
              >
                {t("source", {
                  dominio: dominio(plan.url),
                  fecha: fechaLarga(plan.fecha, locale),
                })}
              </a>
            ) : null}
            {plan.urlAdicional ? (
              <>
                {" · "}
                <a
                  href={plan.urlAdicional}
                  target="_blank"
                  rel="noopener noreferrer nofollow"
                  className="cmp-src underline"
                >
                  {dominio(plan.urlAdicional)}
                </a>
              </>
            ) : null}
          </p>
        </td>
      </tr>
    </>
  );
}

async function Detalle({ detalle }: { detalle: readonly (readonly [string, string])[] }) {
  const t = await getTranslations("comparativa.prices");
  if (!detalle.length) return null;
  return (
    <dl className="space-y-1.5">
      {detalle.map(([clave, valor]) => (
        <div key={clave}>
          <dt className="inline text-muted">{t(clave)}: </dt>
          <dd className="inline text-ink-3">
            <Evidencia>{valor}</Evidencia>
          </dd>
        </div>
      ))}
    </dl>
  );
}
