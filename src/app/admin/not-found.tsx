import Link from "next/link";
import { getTranslations } from "next-intl/server";

/** «No encontrado» dentro del panel de la plataforma, en el idioma del usuario. */
export default async function AdminNotFound() {
  const t = await getTranslations("adminWorkspace");
  return (
    <div className="mp-page mp-page--narrow space-y-3 py-16 text-center">
      <p className="mp-eyebrow">{"404"}</p>
      <h1 className="mp-page-title">{t("notFoundTitle")}</h1>
      <p className="text-sm text-op-muted">{t("notFoundBody")}</p>
      <Link href="/admin/resumen" prefetch={false} className="mp-btn mp-btn--secondary mt-4 inline-flex">{t("notFoundBack")}</Link>
    </div>
  );
}
