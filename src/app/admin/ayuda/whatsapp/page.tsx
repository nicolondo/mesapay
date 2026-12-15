import { notFound } from "next/navigation";
import { getLocale } from "next-intl/server";
import { auth } from "@/auth";
import { helpArticle } from "@/lib/help/content";
import { isLocale } from "@/i18n/config";
import { hasPanelAccess } from "@/lib/whatsapp/panel/access";

export default async function WhatsappHelp() {
  // Sólo quien puede abrir el buzón ve su guía.
  const session = await auth();
  if (!await hasPanelAccess(session?.user?.role, session?.user?.id)) notFound();
  const locale = await getLocale();
  const { article } = helpArticle(
    isLocale(locale) ? locale : "es",
    "primeros-pasos",
    "whatsapp-de-la-plataforma",
    "admin",
  )!;
  return (
    <article className="mp-page mp-page--narrow space-y-4">
      <h1 className="mp-page-title">{article.title}</h1>
      {article.body.split("\n\n").map((p) => (
        <p className="break-words" key={p}>
          {p}
        </p>
      ))}
    </article>
  );
}
