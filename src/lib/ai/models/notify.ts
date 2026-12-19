import { db } from "@/lib/db";
import { getEmailTranslator } from "@/lib/emailIntl";
import { escapeHtml, sendEmail } from "@/lib/mailer";
import type { AiModelEvent } from "@prisma/client";

export async function alertMessage(
  event: Pick<AiModelEvent, "usage" | "preferred" | "effective"> & Partial<Pick<AiModelEvent, "kind" | "detail">>,
  locale?: string | null,
) {
  const { t } = await getEmailTranslator(locale, "aiModels");
  if (event.usage === "catalog") {
    const parts = [t("catalogOutage"), t("reviewEmail")];
    return { subject: t("catalogSubject"), text: parts.join("\n\n"), html: parts.map(s => `<p>${escapeHtml(s)}</p>`).join("") };
  }
  const usage = t(event.usage);
  const subject = t("subject", { usage });
  const incompatible = event.kind === "incompatible" ? event.effective : null;
  const parts = [
    incompatible
      ? t("incompatibleEmail", { usage, preferred: event.preferred, effective: incompatible })
      : event.effective
      ? t("replacedEmail", { usage, preferred: event.preferred, effective: event.effective })
      : t("missingEmail", { usage, preferred: event.preferred }),
    ...(incompatible && event.detail ? [t("incompatibleDetail", { detail: event.detail })] : []),
    ...(event.usage === "whatsapp" || event.usage === "judge" || event.usage === "whatsappSummary" ? [t("waWarning")] : []),
    t("reviewEmail"),
  ];
  return { subject, text: parts.join("\n\n"), html: parts.map(s => `<p>${escapeHtml(s)}</p>`).join("") };
}

/** Recuperable por el cron si el proceso cayó o el mailer no confirmó.
 * El id del evento también deduplica en Resend. */
export async function deliverAlerts(ids?: string[]) {
  const where = { sentAt: null, OR: [{ claimedAt: null }, { claimedAt: { lt: new Date(Date.now() - 300_000) } }] };
  const events = await db.aiModelEvent.findMany({
    where: { ...where, ...(ids ? { id: { in: ids } } : {}) }, orderBy: { createdAt: "asc" }, take: 30,
  });
  if (!events.length) return;
  const admin = await db.user.findFirst({
    where: { role: "platform_admin", disabledAt: null }, orderBy: [{ createdAt: "asc" }, { id: "asc" }], select: { email: true, emailLocale: true },
  });
  if (!admin) return;
  for (const event of events) {
    const { count } = await db.aiModelEvent.updateMany({
      where: { ...where, id: event.id }, data: { claimedAt: new Date() },
    });
    if (!count) continue;
    const sent = await sendEmail({
      to: admin.email, ...await alertMessage(event, admin.emailLocale), sensitive: true, idempotencyKey: "ai-model-" + event.id,
    });
    if (sent) await db.aiModelEvent.update({ where: { id: event.id }, data: { sentAt: new Date() } });
  }
}
