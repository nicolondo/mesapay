import { getTranslations } from "next-intl/server";
import type { Locale } from "@/i18n/config";
import { formatMoney, formatNumber } from "@/lib/format";
import {
  type Competidor,
  type Plan,
  ESTUDIO,
  cargosSoftware,
  competidoresWeb,
  copToCents,
  dominio,
  montoConMoneda,
  planesColombia,
} from "@/content/competencia";
import { fecha as fechaLarga } from "./fecha";
import { SECCION } from "./secciones";
import {
  Cita,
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
  // Elegibilidad POR OFERTA: que el proveedor opere en Colombia no acredita
  // que su tarjeta de precios de otro país se venda aquí. Las ofertas
  // extranjeras van al anexo del PDF, con su país y su moneda.
  const lista = competidoresWeb().filter(
    (c) => planesColombia(c).length > 0 || cargosSoftware(c.id).length > 0,
  );

  return (
    <section className={section}>
      <div className={container}>
        <SectionHead id={SECCION.precios} eyebrow={t("eyebrow")} title={t("title")}>
          <p className={prose}>{t("intro")}</p>
          <p className="max-w-[62ch] text-[15px] leading-relaxed text-muted">{t("note")}</p>
        </SectionHead>

        {/* Sin precio fijado no hay tarjeta de precio de MESAPAY: sólo se
            dice que no se publica y a dónde ir por lo que sí hay. */}
        {ESTUDIO.mesapay.precios === null ? (
          <div className="mt-10 border-l-2 border-terracotta-2 bg-ivory px-4 py-3.5 lg:max-w-[62ch]">
            <p className="text-[14px] font-medium text-ink">{t("mesapay.title")}</p>
            <p className="mt-1 text-[14px] leading-relaxed text-ink-3">{t("mesapay.note")}</p>
            <p className="mt-1 text-[14px] leading-relaxed text-muted">{t("mesapay.detail")}</p>
          </div>
        ) : null}

        <div className="mt-12 space-y-12">
          {lista.map((c) => (
            <FichaPrecios key={c.id} competidor={c} locale={locale} />
          ))}
        </div>

        <div className="mt-12 max-w-[72ch] space-y-2 border-t border-hairline pt-5">
          <p className="text-[14px] leading-relaxed text-muted">{t("foreignNote")}</p>
          <p className="text-[14px] leading-relaxed text-muted">{t("taxes")}</p>
        </div>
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
  const planes = planesColombia(competidor);
  const cargos = cargosSoftware(competidor.id);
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
      {planes.length === 0 ? (
        <p className={`${prose} mt-2 text-[14px]`}>{t("empty")}</p>
      ) : null}
      <div className={planes.length ? "mt-3 overflow-x-auto" : "hidden"}>
        <table className={table}>
          <caption className={caption}>
            {t("caption", { proveedor: competidor.nombre })}
          </caption>
          <thead>
            <tr>
              <th scope="col" className={`${th} w-[55%] text-left`}>
                {t("colPlan")}
              </th>
              <th scope="col" className={`${th} w-[45%] text-right`}>
                {t("colPrice")}
              </th>
            </tr>
          </thead>
          <tbody>
            {planes.map((p, i) => (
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
      {cargos.length ? (
        <div className="mt-4 border-l-2 border-hairline-2 pl-4">
          <p className={`${code} text-muted`}>{t("softwareCharge")}</p>
          {cargos.map((f, i) => (
            <p key={i} className="mt-1.5 max-w-[80ch] text-[13.5px] leading-relaxed text-ink-3">
              <span className="font-mono tabular">
                <Evidencia>{f.tasa}</Evidencia>
              </span>
              {" — "}
              <Evidencia>{t("softwareChargeBase", { base: f.medio })}</Evidencia>
              {f.canal ? (
                <span className="block text-[12.5px] text-muted">
                  <Evidencia>{f.canal}</Evidencia>
                </span>
              ) : null}
              {f.url && f.fecha ? (
                <a
                  href={f.url}
                  target="_blank"
                  rel="noopener noreferrer nofollow"
                  className="cmp-src block text-[12.5px] text-muted underline"
                >
                  {t("source", { dominio: dominio(f.url), fecha: fechaLarga(f.fecha, locale) })}
                </a>
              ) : null}
            </p>
          ))}
        </div>
      ) : null}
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
  // Orden de lectura: primero lo que da, luego lo que limita, luego lo que
  // cuesta aparte y por último el compromiso. En móvil es una columna, así
  // que el orden es la jerarquía.
  const detalle = (
    [
      ["includes", plan.incluye, "incluye"],
      ["limits", plan.limites, "limites"],
      ["extras", plan.costosAparte, "costos_aparte"],
      ["discount", plan.descuentoAnual, "descuento_anual"],
      ["trial", plan.permanenciaPrueba, "permanencia_prueba"],
    ] as const
  ).filter(([, v]) => v);

  return (
    <>
      <tr>
        {/* La fila del plan y la de su detalle son un mismo bloque: la línea
            divisoria la pone la segunda, no esta. */}
        <th scope="row" className={`${td} border-b-0 font-medium`}>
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
        <td className={`${td} border-b-0 text-right`}>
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
      </tr>
      <tr>
        <td colSpan={2} className="border-b border-hairline px-3 pb-4">
          <Detalle detalle={detalle} fuentes={plan.fuentesPorCampo} />
          {plan.notaVerificacion ? (
            <p className="mt-2 max-w-[80ch] text-[13.5px] leading-relaxed text-ink-3">
              <Evidencia>{t("condition", { texto: plan.notaVerificacion })}</Evidencia>
            </p>
          ) : null}
          {/* La cita sostiene una cifra. Sin importe publicado no hay nada
              que sostener, y la cita de portada de un proveedor suele ser
              su mensaje comercial: no se publica. */}
          {plan.citaTextual && plan.precio !== null ? (
            <p className="mt-2 max-w-[80ch] text-[13px] italic leading-relaxed text-muted">
              <Cita texto={plan.citaTextual} />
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

/**
 * Las condiciones del plan. «no lo indica» es un valor: la ficha guarda
 * silencio sobre ese punto, y eso no es lo mismo que no tener dato. Se
 * marca en gris para que no compita con lo que el proveedor sí publica.
 *
 * Cuando el conjunto trae la URL del campo concreto (`fuentes_por_campo`),
 * la condición enlaza a su propia fuente y no sólo a la tarjeta de precios.
 */
async function Detalle({
  detalle,
  fuentes,
}: {
  detalle: readonly (readonly [string, string, string])[];
  fuentes: Record<string, string>;
}) {
  const t = await getTranslations("comparativa.prices");
  if (!detalle.length) return null;
  return (
    <dl className="space-y-1.5">
      {detalle.map(([clave, valor, campo]) => {
        const silencio = /^no lo indica/i.test(valor);
        const fuente = campo ? fuentes[campo] : undefined;
        return (
          <div key={clave}>
            <dt className="inline text-muted">{t(clave)}: </dt>
            <dd className={`inline ${silencio ? "text-muted" : "text-ink-3"}`}>
              <Evidencia>{valor}</Evidencia>
              {fuente ? (
                <>
                  {" "}
                  <a
                    href={fuente}
                    target="_blank"
                    rel="noopener noreferrer nofollow"
                    className="cmp-src text-[12px] text-muted underline"
                  >
                    {dominio(fuente)}
                  </a>
                </>
              ) : null}
            </dd>
          </div>
        );
      })}
    </dl>
  );
}
