import { getTranslations } from "next-intl/server";
import type { Locale } from "@/i18n/config";
import { formatMoney } from "@/lib/format";
import {
  ESTUDIO,
  type Capa,
  type PerfilId,
  copToCents,
  dominio,
  ejemplosDeCosto,
  fuentesExtra,
  sinCifra,
} from "@/content/competencia";
import { fecha as fechaLarga } from "./fecha";
import { enlace, SECCION } from "./secciones";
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

/** Una fórmula de un solo número no añade nada al monto que ya se ve. */
const esCuenta = (formula: string) => /[+×*/()−-]/.test(formula);

/**
 * Ejemplos de costo recurrente.
 *
 * Tres reglas que vienen de la verificación independiente y que el diseño
 * tiene que hacer cumplir:
 *   1. Las condiciones del ejemplo van ÍNTEGRAS y a la vista junto al monto,
 *      nunca en un tooltip: sin ellas, el monto se lee como un precio.
 *   2. El software y el procesamiento de pagos son capas distintas y se
 *      muestran en tablas distintas. No se suman.
 *   3. Los proveedores sin cifra publicable aparecen igual, con lo que falta.
 *      No se ordena nada por monto: no hay ranking.
 *
 * El selector de perfil son enlaces (`?perfil=P2`), así que funciona sin
 * JavaScript y cada perfil tiene su propio enlace.
 */
export async function Ejemplos({
  perfil,
  completa,
  locale,
}: {
  perfil: PerfilId;
  completa: boolean;
  locale: Locale;
}) {
  const t = await getTranslations("comparativa.examples");

  return (
    <section className={section}>
      <div className={container}>
        <SectionHead id={SECCION.ejemplos} eyebrow={t("eyebrow")} title={t("title")}>
          <p className={prose}>{t("intro")}</p>
          <p className="max-w-[62ch] text-[15px] leading-relaxed text-muted">{t("note")}</p>
        </SectionHead>

        <SelectorPerfil
          perfil={perfil}
          completa={completa}
          label={t("profileLabel")}
          hint={t("profileHint")}
        />

        <div className="mt-10 space-y-12">
          <TablaEjemplos perfil={perfil} capa="software" locale={locale} />
          <TablaEjemplos perfil={perfil} capa="pagos" locale={locale} />
          <SinCifra perfil={perfil} locale={locale} />
        </div>
      </div>
    </section>
  );
}

async function SelectorPerfil({
  perfil,
  completa,
  label,
  hint,
}: {
  perfil: PerfilId;
  completa: boolean;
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
              href={`${enlace({ perfil: p.id, completa })}#${SECCION.ejemplos}`}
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

async function TablaEjemplos({
  perfil,
  capa,
  locale,
}: {
  perfil: PerfilId;
  capa: Capa;
  locale: Locale;
}) {
  const t = await getTranslations("comparativa.examples");
  const filas = ejemplosDeCosto(perfil, capa);
  const titulo = capa === "software" ? t("layerSoftware") : t("layerPayments");

  return (
    <article>
      <h3 className={h3}>{titulo}</h3>
      {filas.length === 0 ? (
        <p className={`${prose} mt-3`}>{t("empty")}</p>
      ) : (
        // A 360–390 px una tabla de tres columnas deja las condiciones en
        // una franja de 128 px que obliga a desplazarse para leerlas. Las
        // condiciones son parte del dato, así que en móvil cada ejemplo se
        // apila: proveedor, monto y condiciones completas, una debajo de
        // otra. La tabla vuelve desde `lg`.
        <div className="mt-3 lg:overflow-x-auto">
          <table className={`${table} cmp-apilable`}>
            <caption className={caption}>{t("caption", { perfil })}</caption>
            <thead>
              <tr>
                <th scope="col" className={`${th} w-[30%] text-left`}>
                  {t("colProvider")}
                </th>
                <th scope="col" className={`${th} w-[18%] text-right`}>
                  {t("colAmount")}
                </th>
                <th scope="col" className={`${th} text-left`}>
                  {t("colConditions")}
                </th>
              </tr>
            </thead>
            <tbody>
              {filas.map(({ competidor, costo }) => (
                <tr key={competidor.id}>
                  <th scope="row" className={`${td} font-medium`}>
                    {competidor.nombre}
                    <span className="mt-1 block text-[13px] font-normal leading-snug text-muted">
                      <Evidencia>{costo.plan}</Evidencia>
                    </span>
                    <span className={`${code} mt-1.5 block text-muted`}>
                      {t(`estado.${costo.estado}`)}
                    </span>
                  </th>
                  <td className={`${td} cmp-monto text-right`}>
                    <span className={`${money} block text-ink`}>
                      {costo.monto !== null
                        ? `${formatMoney(copToCents(costo.monto), { currency: "COP", locale })} COP`
                        : null}
                    </span>
                    {esCuenta(costo.formulaLegible) ? (
                      // La cuenta se muestra con la convención de números de
                      // la casa; el validador evalúa la fórmula original.
                      <span className="mt-1 block text-[12px] leading-snug text-muted">
                        {t("formula", { formula: costo.formulaLegible })}
                      </span>
                    ) : null}
                  </td>
                  <td className={`${td} cmp-condiciones text-[13.5px] leading-relaxed text-ink-3`}>
                    {/* Las condiciones van completas: son parte del dato. */}
                    <Evidencia>{costo.condiciones}</Evidencia>
                    {costo.alternativa ? (
                      <div className="mt-3 border-l border-hairline-2 pl-3">
                        <p className={`${code} text-muted`}>{t("alternative")}</p>
                        <p className="mt-1">
                          <span className={`${money} text-ink`}>
                            {costo.alternativa.monto !== null
                              ? `${formatMoney(copToCents(costo.alternativa.monto), {
                                  currency: "COP",
                                  locale,
                                })} COP`
                              : null}
                          </span>
                        </p>
                        <p className="mt-1">
                          <Evidencia>{costo.alternativa.condiciones}</Evidencia>
                        </p>
                        {esCuenta(costo.alternativa.formulaLegible) ? (
                          <p className="mt-1 text-[12px] text-muted">
                            {t("formula", { formula: costo.alternativa.formulaLegible })}
                          </p>
                        ) : null}
                      </div>
                    ) : null}
                    <p className="mt-2 text-[12.5px] text-muted">
                      {costo.url && costo.fecha ? (
                        <a
                          href={costo.url}
                          target="_blank"
                          rel="noopener noreferrer nofollow"
                          className="cmp-src underline"
                        >
                          {t("source", {
                            dominio: dominio(costo.url),
                            fecha: fechaLarga(costo.fecha, locale),
                          })}
                        </a>
                      ) : null}
                      {fuentesExtra(costo).map((u) => (
                        <span key={u}>
                          {" · "}
                          <a
                            href={u}
                            target="_blank"
                            rel="noopener noreferrer nofollow"
                            className="cmp-src underline"
                          >
                            {dominio(u)}
                          </a>
                        </span>
                      ))}
                    </p>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </article>
  );
}

async function SinCifra({ perfil, locale }: { perfil: PerfilId; locale: Locale }) {
  const t = await getTranslations("comparativa.examples.notCalculable");
  const te = await getTranslations("comparativa.examples");
  const filas = sinCifra(perfil);
  if (!filas.length) return null;

  return (
    <article>
      <h3 className={h3}>{t("title")}</h3>
      <p className={`${prose} mt-3`}>{t("intro", { perfil })}</p>
      <div className="mt-3 lg:overflow-x-auto">
        <table className={`${table} cmp-apilable`}>
          <caption className={caption}>{t("caption", { perfil })}</caption>
          <thead>
            <tr>
              <th scope="col" className={`${th} w-[30%] text-left`}>
                {t("colProvider")}
              </th>
              <th scope="col" className={`${th} text-left`}>
                {t("colReason")}
              </th>
            </tr>
          </thead>
          <tbody>
            {filas.map(({ competidor, costo }) => (
              <tr key={competidor.id}>
                <th scope="row" className={`${td} font-normal`}>
                  {competidor.nombre}
                  {costo.plan ? (
                    <span className="mt-1 block text-[13px] leading-snug text-muted">
                      <Evidencia>{costo.plan}</Evidencia>
                    </span>
                  ) : null}
                </th>
                <td className={`${td} text-[13.5px] leading-relaxed text-ink-3`}>
                  <Evidencia>{costo.motivo}</Evidencia>
                  {costo.url && costo.fecha ? (
                    <p className="mt-1.5 text-[12.5px] text-muted">
                      <a
                        href={costo.url}
                        target="_blank"
                        rel="noopener noreferrer nofollow"
                        className="cmp-src underline"
                      >
                        {te("source", {
                          dominio: dominio(costo.url),
                          fecha: fechaLarga(costo.fecha, locale),
                        })}
                      </a>
                      {fuentesExtra(costo).map((u) => (
                        <span key={u}>
                          {" · "}
                          <a
                            href={u}
                            target="_blank"
                            rel="noopener noreferrer nofollow"
                            className="cmp-src underline"
                          >
                            {dominio(u)}
                          </a>
                        </span>
                      ))}
                    </p>
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </article>
  );
}
