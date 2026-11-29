import { headers } from "next/headers";
import { notFound } from "next/navigation";
import { isConnectorActionOrigin } from "@/lib/crm/mcp/browserOrigin";
import { activeGrantWhere } from "@/lib/crm/mcp/grant";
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
  const [config, grants] = await Promise.all([
    db.platformConfig.findUnique({
      where: { id: "singleton" },
      select: { crmMcpSalesEnabled: true },
    }),
    db.crmMcpGrant.findMany({
      where: {
        tokens: { some: {} },
        OR: [activeGrantWhere(new Date()), { revokedAt: { not: null } }],
      },
      distinct: ["userId", "clientId"],
      select: {
        id: true,
        user: { select: { email: true } },
        client: { select: { name: true } },
        authorizationExpiresAt: true,
        createdAt: true,
        lastUsedAt: true,
        revokedAt: true,
      },
      orderBy: [
        { revokedAt: { sort: "desc", nulls: "first" } },
        { createdAt: "desc" },
        { id: "desc" },
      ],
    }),
  ]);
  const enabled = config?.crmMcpSalesEnabled ?? false;
  async function revoke(data: FormData) {
    "use server";
    if (!isConnectorActionOrigin(await headers())) notFound();
    const actor = (await auth())?.user;
    if (!actor?.id || actor.role !== "platform_admin") return;
    await db.$transaction(async (tx) => {
      const grant = await tx.crmMcpGrant.findUnique({
        where: { id: String(data.get("grant")) },
        select: { clientId: true, userId: true },
      });
      if (!grant) return;
      const result = await tx.crmMcpGrant.updateMany({
        where: { ...grant, revokedAt: null },
        data: { revokedAt: new Date() },
      });
      if (result.count)
        await tx.auditEvent.create({
          data: {
            actorUserId: actor.id,
            actorEmail: actor.email ?? "",
            actorRole: actor.role,
            kind: "crm.mcp.revoke",
            summary: "crm.mcp.revoke",
            targetType: "user",
            targetId: grant.userId,
            diff: { clientId: grant.clientId, count: result.count },
          },
        });
    });
    revalidatePath("/admin/configuracion");
  }
  async function changeSalesAccess(data: FormData) {
    "use server";
    if (!isConnectorActionOrigin(await headers())) notFound();
    const actor = (await auth())?.user;
    if (
      !actor?.id ||
      actor.role !== "platform_admin" ||
      data.get("confirmation") !== "yes"
    )
      return;
    await db.$transaction(async (tx) => {
      await tx.platformConfig.upsert({
        where: { id: "singleton" },
        create: { id: "singleton" },
        update: {},
      });
      const change = await tx.platformConfig.updateMany({
        where: { id: "singleton", crmMcpSalesEnabled: enabled },
        data: { crmMcpSalesEnabled: !enabled, updatedById: actor.id },
      });
      if (change.count)
        await tx.auditEvent.create({
          data: {
            actorUserId: actor.id,
            actorEmail: actor.email ?? "",
            actorRole: actor.role,
            kind: "crm.mcp.sales_access",
            summary: "crm.mcp.sales_access",
            targetType: "PlatformConfig",
            targetId: "singleton",
            diff: {
              before: { crmMcpSalesEnabled: enabled },
              after: { crmMcpSalesEnabled: !enabled },
            },
          },
        });
    });
    revalidatePath("/admin/configuracion");
  }
  return (
    <section className="mb-6 space-y-3 rounded-2xl border border-op-border bg-op-surface p-5">
      <h2 className="font-display text-xl">{t("title")}</h2>
      <p>{t("lifetimeNotice")}</p>
      <Link className="underline" href="/admin/ayuda/conectar-crm">
        {t("help")}
      </Link>
      <form
        key={String(enabled)}
        action={changeSalesAccess}
        className="space-y-2 border-t py-3"
      >
        <p>{t(enabled ? "salesOn" : "salesOff")}</p>
        <label className="flex items-center gap-2">
          <input type="checkbox" name="confirmation" value="yes" required />
          {t(enabled ? "confirmDisable" : "confirmEnable")}
        </label>
        <button className="underline" type="submit">
          {t("apply")}
        </button>
      </form>
      {!grants.length && <p>{t("empty")}</p>}
      {grants.map((grant) => (
        <form action={revoke} key={grant.id} className="border-t py-3">
          <strong>{grant.client.name}</strong>
          <p>
            {grant.revokedAt
              ? t("revokedOn", {
                  date: formatDate(grant.revokedAt, { locale }),
                })
              : grant.authorizationExpiresAt
                ? t("expiresOn", {
                    date: formatDate(grant.authorizationExpiresAt, { locale }),
                  })
                : t("noExpiry")}
          </p>
          <p>{t("owner", { email: grant.user.email })}</p>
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
          {!grant.revokedAt && (
            <button className="underline" name="grant" value={grant.id}>
              {t("revokeAll")}
            </button>
          )}
        </form>
      ))}
    </section>
  );
}
