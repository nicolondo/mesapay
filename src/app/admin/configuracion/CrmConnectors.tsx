import Link from "next/link";
import { getTranslations, getLocale } from "next-intl/server";
import { revalidatePath } from "next/cache";
import { auth } from "@/auth";
import { db } from "@/lib/db";
import { formatDate } from "@/lib/format";
import { isLocale } from "@/i18n/config";

export async function CrmConnectors() {
  const user = (await auth())?.user;
  if (!user?.id || user.role !== "platform_admin") return null;
  const t = await getTranslations("crmConnector");
  const language = await getLocale();
  const locale = isLocale(language) ? language : "es";
  const grants = await db.crmMcpGrant.findMany({
    where: { userId: user.id, revokedAt: null, expiresAt: { gt: new Date() } },
    select: {
      id: true,
      client: { select: { name: true } },
      createdAt: true,
      lastUsedAt: true,
    },
    orderBy: { createdAt: "desc" },
  });
  async function revoke(data: FormData) {
    "use server";
    const actor = (await auth())?.user;
    if (!actor?.id || actor.role !== "platform_admin") return;
    await db.crmMcpGrant.updateMany({
      where: {
        id: String(data.get("grant")),
        userId: actor.id,
        revokedAt: null,
      },
      data: { revokedAt: new Date() },
    });
    revalidatePath("/admin/configuracion");
  }
  return (
    <section className="mb-6 space-y-3 rounded-2xl border border-op-border bg-op-surface p-5">
      <h2 className="font-display text-xl">{t("title")}</h2>
      <Link className="underline" href="/admin/ayuda/conectar-crm">
        {t("help")}
      </Link>
      {!grants.length && <p>{t("empty")}</p>}
      {grants.map((grant) => (
        <form action={revoke} key={grant.id} className="border-t py-3">
          <strong>{grant.client.name}</strong>
          <p>
            {t("created", { date: formatDate(grant.createdAt, { locale }) })}
          </p>
          <p>
            {t("last", {
              date: grant.lastUsedAt
                ? formatDate(grant.lastUsedAt, { locale })
                : t("never"),
            })}
          </p>
          <button className="underline" name="grant" value={grant.id}>
            {t("revoke")}
          </button>
        </form>
      ))}
    </section>
  );
}
