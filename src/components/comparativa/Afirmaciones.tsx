import { getTranslations } from "next-intl/server";
import type { Locale } from "@/i18n/config";
import { ESTUDIO, dominio } from "@/content/competencia";
import { fecha as fechaLarga } from "./fecha";
import { SECCION } from "./secciones";
import { Evidencia, SectionHead, container, prose, section } from "./ui";

/**
 * Lo que dicen las fuentes.
 *
 * El texto NO se redacta acá: llega ya escrito y aprobado en
 * `afirmaciones.csv`, con su fuente, su fecha y la condición bajo la cual es
 * cierto. Texto y condición van juntos: separarlos convertiría una
 * afirmación acotada en una general. Si el catálogo está vacío, la sección
 * lo dice en vez de rellenarse con conclusiones propias.
 */
export async function Afirmaciones({ locale }: { locale: Locale }) {
  const t = await getTranslations("comparativa.findings");
  const lista = ESTUDIO.afirmaciones;

  return (
    <section className={section}>
      <div className={container}>
        <SectionHead id={SECCION.hallazgos} eyebrow={t("eyebrow")} title={t("title")}>
          <p className={prose}>{t("intro")}</p>
        </SectionHead>

        {lista.length === 0 ? (
          <p className={`${prose} mt-8`}>{t("empty")}</p>
        ) : (
          <ol className="mt-10 grid gap-x-10 gap-y-8 lg:grid-cols-2">
            {lista.map((a) => (
              <li key={a.id} className="border-t border-hairline pt-5">
                <p className="text-[16.5px] leading-relaxed text-ink">
                  <Evidencia>{a.texto}</Evidencia>
                </p>
                {a.condicion ? (
                  <p className="mt-2 max-w-[62ch] text-[14px] leading-relaxed text-ink-3">
                    <Evidencia>{a.condicion}</Evidencia>
                  </p>
                ) : null}
                <p className="mt-2 text-[13px] text-muted">
                  {a.url ? (
                    <a
                      href={a.url}
                      target="_blank"
                      rel="noopener noreferrer nofollow"
                      className="cmp-src underline"
                    >
                      {t("source", {
                        dominio: dominio(a.url),
                        fecha: a.fecha ? fechaLarga(a.fecha, locale) : "",
                      })}
                    </a>
                  ) : null}
                  {a.urlAdicional ? (
                    <>
                      {" · "}
                      <a
                        href={a.urlAdicional}
                        target="_blank"
                        rel="noopener noreferrer nofollow"
                        className="cmp-src underline"
                      >
                        {dominio(a.urlAdicional)}
                      </a>
                    </>
                  ) : null}
                </p>
              </li>
            ))}
          </ol>
        )}

        {ESTUDIO.comisiones.excluidas.length ? (
          <div className="mt-12 max-w-[62ch] border-t border-hairline pt-5">
            {ESTUDIO.comisiones.excluidas.map((e) => (
              <p key={e.proveedor} className="text-[14px] leading-relaxed text-muted">
                <Evidencia>{e.motivo}</Evidencia>
              </p>
            ))}
          </div>
        ) : null}
      </div>
    </section>
  );
}
