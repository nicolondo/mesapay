import Link from "next/link";
import { getTranslations } from "next-intl/server";
import { Models } from "./Models";

export default async function ModelsPage() {
  const t = await getTranslations("aiModels");
  return (
    <div className="mp-page">
      <Link href="/admin/configuracion" className="inline-flex min-h-11 items-center text-sm text-op-muted hover:underline">
        {t("back")}
      </Link>
      <Models />
    </div>
  );
}
