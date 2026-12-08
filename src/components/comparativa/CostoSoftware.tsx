import { getTranslations } from "next-intl/server";
import type { Locale } from "@/i18n/config";
import { formatDate, formatMoney } from "@/lib/format";
import {
  ESTUDIO,
  type Competidor,
  type Costo,
  type PerfilId,
  type Plan,
  cifraCosto,
  comisionesDe,
  competidoresSoftware,
  copToCents,
  porCosto,
} from "@/content/competencia";
import { PERFIL_PARAM, SECCION } from "./secciones";
import {
  Evidencia,
  FuenteLink,
  SectionHead,
  caption,
  code,
  container,
  money,
  prose,
  section,
  table,
  td,
  th,
} from "./ui";

/**
 * Costo mensual del software por perfil.
 *
 * El selector de perfil son ENLACES (`?perfil=P2#costo-del-software`), no
 * botones con JavaScript: la página es un Server Component y el perfil se
 * resuelve en el servidor, así que funciona igual con el JS apagado, se
 * puede compartir el enlace de un perfil y el PDF usa el mismo cálculo.
 *
 * Lo que no se puede cerrar NO se cierra: se muestra «desde $X» con el
 * motivo exacto que registró la investigación, nunca una cifra inventada.
 */
export async function CostoSoftware({
  perfil,
  locale,
}: {
  perfil: PerfilId;
  locale: Locale;
}) {
  const t = await getTranslations("comparativa");
  const lista = [...competidoresSoftware()].sort(porCosto(perfil));

  return (
    <section className={section}>
      <div className={container}>
        <SectionHead id={SECCION.software} eyebrow={t("software.eyebrow")} title={t("software.title")}>
          <p className={prose}>{t("software.intro")}</p>
          <p className="max-w-[62ch] text-[15px] leading-relaxed text-muted">
            {t("software.note")}
          </p>
        </SectionHead>

        <SelectorPerfil perfil={perfil} label={t("software.profileLabel")} hint={t("software.profileHint")} />

        <div className="mt-8 overflow-x-auto">
          <table className={table}>
            <caption className={caption}>{t("software.caption", { perfil })}</caption>
            <thead>
              <tr>
                <th scope="col" className={`${th} w-[42%] text-left sm:w-[30%]`}>
                  {t("software.colProvider")}
                </th>
                <th scope="col" className={`${th} hidden text-left lg:table-cell`}>
                  {t("software.colBreakdown")}
                </th>
                <th scope="col" className={`${th} text-right`}>
                  {t("software.colTotal")}
                </th>
              </tr>
            </thead>
            <tbody>
              <FilaMesapay
                t={{
                  plan: t("software.mesapay.plan"),
                  total: t("software.mesapay.total"),
                  nota: t("software.mesapay.note"),
                  detalle: t("software.mesapay.detail"),
                }}
              />
              {lista.map((c) => (
                <FilaCompetidor key={c.id} competidor={c} perfil={perfil} locale={locale} />
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </section>
  );
}

/* --------------------------- selector de perfil --------------------------- */

async function SelectorPerfil({
  perfil,
  label,
  hint,
}: {
  perfil: PerfilId;
  label: string;
  hint: string;
}) {
  const t = await getTranslations("comparativa.method.profiles");
  return (
    <div className="mt-8">
      <p className={`${code} text-muted`}>{label}</p>
      <nav aria-label={label} className="mt-3 flex flex-wrap gap-2">
        {ESTUDIO.perfiles.map((p) => {
          const activo = p.id === perfil;
          return (
            <a
              key={p.id}
              href={`?${PERFIL_PARAM}=${p.id}#${SECCION.software}`}
              aria-current={activo ? "true" : undefined}
              className={`inline-flex min-h-11 items-center gap-2 rounded-[var(--radius-btn)] border px-4 py-2 text-[14px] transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink ${
                activo
                  ? "border-ink bg-ink text-bone"
                  : "border-hairline-2 bg-ivory text-ink hover:border-ink/30"
              }`}
            >
              <span className="font-mono text-[12px] tracking-[0.08em]">{p.id}</span>
              <span>{t(`names.${p.id}`)}</span>
            </a>
          );
        })}
      </nav>
      <p className="mt-3 text-[13.5px] text-muted">{hint}</p>
    </div>
  );
}

/* ------------------------------ fila MESAPAY ------------------------------ */

function FilaMesapay({
  t,
}: {
  t: { plan: string; total: string; nota: string; detalle: string };
}) {
  return (
    <>
      <tr className="bg-cream/40">
        <th scope="row" className={`${td} border-l-2 border-terracotta-2 font-medium`}>
          {"MESAPAY"}
          <span className="mt-1 block text-[13px] font-normal leading-snug text-ink-3">
            {t.plan}
          </span>
        </th>
        <td className={`${td} hidden text-[13.5px] leading-relaxed text-ink-3 lg:table-cell`}>
          {t.nota}
        </td>
        <td className={`${td} text-right`}>
          <span className="text-[14px] text-ink">{t.total}</span>
        </td>
      </tr>
      <tr className="bg-cream/40">
        <td colSpan={3} className={`${td} pt-0 text-[13.5px] leading-relaxed text-ink-3`}>
          <span className="lg:hidden">{t.nota} </span>
          {t.detalle}
        </td>
      </tr>
    </>
  );
}

/* ---------------------------- fila competidor ---------------------------- */

async function FilaCompetidor({
  competidor,
  perfil,
  locale,
}: {
  competidor: Competidor;
  perfil: PerfilId;
  locale: Locale;
}) {
  const t = await getTranslations("comparativa");
  const costo = competidor.costos[perfil];
  const cifra = cifraCosto(costo);
  const cerrado = costo.calculable && costo.total !== null;

  return (
    <>
      <tr>
        <th scope="row" className={`${td} font-medium`}>
          <FuenteLink url={competidor.urlOficial} label={competidor.nombre}>
            {competidor.nombre}
          </FuenteLink>
          <span className="mt-1 block text-[13px] font-normal leading-snug text-muted">
            <Evidencia>{costo.plan}</Evidencia>
          </span>
        </th>
        <td className={`${td} hidden lg:table-cell`}>
          <Componentes costo={costo} locale={locale} />
        </td>
        <td className={`${td} text-right`}>
          {cifra === null ? (
            <span className="text-[13.5px] text-muted">{t("software.noFigure")}</span>
          ) : (
            <>
              <span className={`${money} block text-ink`}>
                {cerrado
                  ? formatMoney(copToCents(cifra), { currency: "COP", locale })
                  : t("software.from", {
                      monto: formatMoney(copToCents(cifra), { currency: "COP", locale }),
                    })}
              </span>
              {!cerrado ? (
                <span className="mt-1 block text-[12px] uppercase tracking-[0.06em] text-muted">
                  {t("software.notClosed")}
                </span>
              ) : null}
            </>
          )}
        </td>
      </tr>
      <tr>
        <td colSpan={3} className="border-b border-hairline px-3 pb-4">
          <div className="lg:hidden">
            <Componentes costo={costo} locale={locale} />
          </div>
          {/* El motivo de un total abierto queda SIEMPRE a la vista: es la
              diferencia entre «desde $X» y una cifra inventada. El resto del
              detalle se pliega para que la tabla se pueda recorrer. */}
          {!cerrado && costo.motivoNoCalculable ? (
            <p className="mt-2 max-w-[70ch] text-[13.5px] leading-relaxed text-ink-3">
              <Evidencia>
                {t("software.notClosedWhy", { motivo: costo.motivoNoCalculable })}
              </Evidencia>
            </p>
          ) : null}
          <Detalle competidor={competidor} costo={costo} locale={locale} />
        </td>
      </tr>
    </>
  );
}

function Componentes({ costo, locale }: { costo: Costo; locale: Locale }) {
  const partes = (
    [
      ["software", costo.software],
      ["documents", costo.documentos],
      ["variable", costo.variable],
      ["hardware", costo.hardware],
    ] as const
  ).filter(([, v]) => typeof v === "number" && v > 0);
  if (!partes.length) return null;
  // Un solo componente que vale lo mismo que el total no es un desglose:
  // repetirlo al lado de la cifra sólo añade ruido.
  if (partes.length === 1 && partes[0][1] === costo.total) return null;
  return <ComponentesLista partes={partes} locale={locale} />;
}

/**
 * Cómo se calculó el costo y qué incluye cada plan publicado. Plegado: la
 * tabla tiene veinte proveedores y con todo el detalle abierto no se puede
 * recorrer.
 */
async function Detalle({
  competidor,
  costo,
  locale,
}: {
  competidor: Competidor;
  costo: Costo;
  locale: Locale;
}) {
  const t = await getTranslations("comparativa.software");
  const comision = comisionesDe(competidor.id);
  return (
    <details className="mt-3 max-w-[80ch] text-[13.5px]">
      <summary className="cursor-pointer list-none text-ink underline decoration-hairline-2 underline-offset-4 hover:decoration-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink">
        {t("detail")}
      </summary>
      <div className="mt-3 space-y-4 border-l border-hairline-2 pl-4">
        <div>
          <p className="max-w-[70ch] leading-relaxed text-ink-3">
            <Evidencia>{costo.desglose}</Evidencia>
          </p>
          {costo.supuestos ? (
            <p className="mt-1.5 max-w-[70ch] text-[13px] leading-relaxed text-muted">
              <Evidencia>{t("assumptions", { texto: costo.supuestos })}</Evidencia>
            </p>
          ) : null}
          <p className="mt-1.5 text-[13px] text-muted">
            <Evidencia>{t("vat", { estado: costo.ivaEstado })}</Evidencia>
            {costo.url && costo.fecha ? (
              <>
                {" · "}
                <FuenteLink
                  url={costo.url}
                  label={`${competidor.nombre} — ${costo.url}`}
                  className="underline"
                >
                  {t("source", { fecha: fecha(costo.fecha, locale) })}
                </FuenteLink>
              </>
            ) : null}
          </p>
        </div>
        {competidor.planes.map((p, i) => (
          <PlanFicha key={`${p.plan}-${i}`} plan={p} locale={locale} nombre={competidor.nombre} />
        ))}
        {comision?.filas.length ? (
          <div className="text-[13px] leading-relaxed text-muted">
            {comision.filas.map((f, i) => (
              <p key={i}>
                <Evidencia>
                  {f.canal} · {f.medio}: {f.tasa}
                </Evidencia>
              </p>
            ))}
          </div>
        ) : null}
      </div>
    </details>
  );
}

async function ComponentesLista({
  partes,
  locale,
}: {
  partes: readonly (readonly [string, number | null])[];
  locale: Locale;
}) {
  const t = await getTranslations("comparativa.software.breakdown");
  return (
    <dl className="flex flex-col gap-1">
      {partes.map(([clave, valor]) => (
        <div key={clave} className="flex items-baseline justify-between gap-3 text-[13px]">
          <dt className="text-muted">{t(clave)}</dt>
          <dd className="font-mono tabular text-ink-3">
            {formatMoney(copToCents(valor as number), { currency: "COP", locale })}
          </dd>
        </div>
      ))}
    </dl>
  );
}

async function PlanFicha({
  plan,
  locale,
  nombre,
}: {
  plan: Plan;
  locale: Locale;
  nombre: string;
}) {
  const t = await getTranslations("comparativa.software");
  const precio = plan.precioCopEquiv ?? plan.precio;
  return (
    <div>
      <p className="font-medium text-ink">
        <Evidencia>{plan.plan}</Evidencia>
        {plan.nivelFuente === "secundaria" ? (
          <span className="ml-2 text-[12px] font-normal uppercase tracking-[0.06em] text-muted">
            {t("secondarySource")}
          </span>
        ) : null}
      </p>
      <p className="mt-0.5 text-[13px] text-ink-3">
        {typeof precio === "number" && precio > 0
          ? t("planPrice", {
              monto: formatMoney(copToCents(precio), { currency: "COP", locale }),
            })
          : t("planNoPrice")}
        {plan.unidad ? (
          <>
            {" · "}
            <Evidencia>{t("planUnit", { unidad: plan.unidad })}</Evidencia>
          </>
        ) : null}
      </p>
      <dl className="mt-2 space-y-1.5 text-[13px] leading-relaxed">
        {(
          [
            ["includes", plan.incluye],
            ["limits", plan.limites],
            ["extras", plan.costosAparte],
            ["trial", plan.permanenciaPrueba],
          ] as const
        )
          .filter(([, v]) => v)
          .map(([clave, valor]) => (
            <div key={clave}>
              <dt className="inline text-muted">{t(clave)}: </dt>
              <dd className="inline text-ink-3">
                <Evidencia>{valor}</Evidencia>
              </dd>
            </div>
          ))}
      </dl>
      {plan.url && plan.fecha ? (
        <p className="mt-1.5 text-[12.5px] text-muted">
          <FuenteLink url={plan.url} label={`${nombre} — ${plan.plan}`} className="underline">
            {t("source", { fecha: fecha(plan.fecha, locale) })}
          </FuenteLink>
        </p>
      ) : null}
    </div>
  );
}

/** Fecha sólo-día: se fija a mediodía UTC para que no se corra un día. */
export function fecha(iso: string, locale: Locale): string {
  return formatDate(`${iso}T12:00:00Z`, {
    locale,
    timeZone: "UTC",
    dateStyle: "long",
    timeStyle: undefined,
  });
}
