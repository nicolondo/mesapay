import { notFound, redirect } from "next/navigation";
import { getTranslations } from "next-intl/server";
import { auth } from "@/auth";
import { db } from "@/lib/db";
import { getCrmContext } from "@/lib/crm/access";
import { loadLeadDetail } from "@/lib/crm/leadDetail";
import { CrmLeadDetailClient } from "./CrmLeadDetailClient";
import { Role, type CrmStage } from "@prisma/client";

export const dynamic = "force-dynamic";

export default async function CrmLeadDetailPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const session = await auth();
  if (!session?.user) redirect("/signin?callbackUrl=/comercial/crm");

  const ctx = await getCrmContext();
  if (!ctx) redirect("/");

  const { id } = await params;
  const t = await getTranslations("crm");

  // Misma carga que `GET /api/crm/leads/[id]`: la ficha se revalida sola por
  // esa ruta, así que las dos formas tienen que ser la misma.
  const detail = await loadLeadDetail(db, id, ctx.visibleUserIds);
  if (!detail) notFound();
  const { lead, contacts, activities, appointments } = detail;

  // Team members for reassign sheet (gerente/admin only).
  // `me` desde DB (no de la sesión JWT) para que el cambio de nombre en
  // Mi perfil aplique de inmediato en {{comercial}} sin re-login.
  const [teamMembers, emailAccount, me] = await Promise.all([
    ctx.role === "gerente_comercial" || ctx.role === "platform_admin"
      ? db.user.findMany({
          where:
            ctx.role === "gerente_comercial"
              ? { managerId: ctx.userId }
              : { role: { in: ["comercial", "gerente_comercial"] as Role[] } },
          select: { id: true, name: true, email: true },
          orderBy: { name: "asc" },
        })
      : Promise.resolve([]),
    db.crmEmailAccount.findUnique({
      where: { userId: ctx.userId },
      select: { verifiedAt: true },
    }),
    db.user.findUnique({
      where: { id: ctx.userId },
      select: { name: true },
    }),
  ]);

  // Vecinos en la misma etapa (mismo orden que el pipeline) para navegar
  // con ← / → desde el detalle. A la escala actual (cientos de leads) traer
  // los ids es trivial; si crece, se cambia por cursores.
  const stageLeadIds = await db.crmLead.findMany({
    where: {
      stage: lead.stage as CrmStage,
      ...(ctx.visibleUserIds !== null
        ? { assignedToUserId: { in: ctx.visibleUserIds } }
        : {}),
    },
    orderBy: [
      { lastActivityAt: { sort: "desc", nulls: "last" } },
      { createdAt: "desc" },
    ],
    select: { id: true },
    take: 1000,
  });
  const stageIdx = stageLeadIds.findIndex((l) => l.id === id);
  const prevLeadId = stageIdx > 0 ? stageLeadIds[stageIdx - 1].id : null;
  const nextLeadId =
    stageIdx >= 0 && stageIdx < stageLeadIds.length - 1
      ? stageLeadIds[stageIdx + 1].id
      : null;
  const stagePos =
    stageIdx >= 0 ? { index: stageIdx + 1, total: stageLeadIds.length } : null;

  const stageLabels: Record<string, string> = {
    nuevo: t("stageNuevo"),
    contactado: t("stageContactado"),
    demo_agendada: t("stageDemoAgendada"),
    demo_realizada: t("stageDemoRealizada"),
    propuesta_enviada: t("stagePropuestaEnviada"),
    negociacion: t("stageNegociacion"),
    ganado: t("stageGanado"),
    perdido: t("stagePerdido"),
  };

  return (
    <CrmLeadDetailClient
      lead={lead}
      contacts={contacts}
      activities={activities}
      appointments={appointments}
      teamMembers={teamMembers}
      role={ctx.role}
      userId={ctx.userId}
      countryCode={ctx.countryCode ?? lead.countryCode}
      currentUserName={me?.name ?? session.user.name ?? ""}
      stageLabels={stageLabels}
      hasEmailAccount={!!emailAccount?.verifiedAt}
      prevLeadId={prevLeadId}
      nextLeadId={nextLeadId}
      stagePos={stagePos}
    />
  );
}
