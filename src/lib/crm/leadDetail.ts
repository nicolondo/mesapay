/**
 * Carga de la ficha de un lead — UNA sola consulta/serialización para la página
 * (server component) y para `GET /api/crm/leads/[id]`.
 *
 * La ficha se revalida sola desde esa ruta (ver CrmLeadDetailClient): el payload
 * que guarda el router del cliente para cada entrada del historial se reproduce
 * tal cual en una navegación atrás/adelante, así que la pantalla tiene que poder
 * pedir los datos de nuevo. Si las dos formas se separan, la revalidación
 * pisaría la ficha con campos vacíos — por eso viven acá juntas.
 */
import type { CrmLeadChannel, CrmLeadDataSource, Prisma, PrismaClient } from "@prisma/client";

export type LeadDetailLead = {
  id: string;
  name: string;
  countryCode: string;
  stage: string;
  priority: string;
  address: string | null;
  zone: string | null;
  businessType: string | null;
  source: string | null;
  // Procedencia (#665): de dónde salió el lead y por qué canal se dio de alta.
  dataSource: CrmLeadDataSource;
  createdVia: CrmLeadChannel;
  planProposed: string | null;
  unitsCount: number | null;
  unitNames: string[];
  notes: string | null;
  lostReason: string | null;
  nextActionAt: string | null;
  lastActivityAt: string | null;
  createdAt: string;
  restaurantId: string | null;
  city: { id: string; name: string } | null;
  assignedTo: { id: string; name: string | null; email: string } | null;
  createdBy: { id: string; name: string | null; email: string } | null;
};

export type LeadDetailContact = {
  id: string;
  name: string;
  role: string | null;
  phone: string | null;
  email: string | null;
  isPrimary: boolean;
  notes: string | null;
};

export type LeadDetailActivity = {
  id: string;
  type: string;
  content: string;
  createdAt: string;
  user: { id: string; name: string | null; email: string };
};

export type LeadDetailAppointment = {
  id: string;
  title: string;
  startsAt: string;
  endsAt: string;
  notes: string | null;
  status: string;
};

export type LeadDetailPayload = {
  lead: LeadDetailLead;
  contacts: LeadDetailContact[];
  activities: LeadDetailActivity[];
  appointments: LeadDetailAppointment[];
};

/** Máximo de actividades de la bitácora que viajan a la ficha. */
export const LEAD_ACTIVITY_LIMIT = 30;
/** Máximo de citas próximas que viajan a la ficha. */
export const LEAD_APPOINTMENT_LIMIT = 10;

type Client = PrismaClient | Prisma.TransactionClient;

/**
 * Lee la ficha completa. Devuelve null si el lead no existe o queda fuera del
 * alcance de quien pregunta (`visibleUserIds === null` = sin restricción).
 * `assignedToUserId` y `stage` salen aparte: la página los necesita para los
 * vecinos de la misma etapa, y no son parte del payload de pantalla.
 */
export async function loadLeadDetail(
  db: Client,
  id: string,
  visibleUserIds: string[] | null,
): Promise<(LeadDetailPayload & { assignedToUserId: string }) | null> {
  const lead = await db.crmLead.findUnique({
    where: { id },
    include: {
      city: { select: { id: true, name: true } },
      assignedTo: { select: { id: true, name: true, email: true } },
      createdBy: { select: { id: true, name: true, email: true } },
    },
  });
  if (!lead) return null;
  if (visibleUserIds !== null && !visibleUserIds.includes(lead.assignedToUserId)) return null;

  const now = new Date();
  const [contacts, activities, appointments] = await Promise.all([
    db.crmContact.findMany({ where: { leadId: id }, orderBy: [{ isPrimary: "desc" }, { id: "asc" }] }),
    db.crmActivity.findMany({
      where: { leadId: id },
      orderBy: { createdAt: "desc" },
      take: LEAD_ACTIVITY_LIMIT,
      include: { user: { select: { id: true, name: true, email: true } } },
    }),
    db.crmAppointment.findMany({
      where: { leadId: id, status: "scheduled", startsAt: { gte: now } },
      orderBy: { startsAt: "asc" },
      take: LEAD_APPOINTMENT_LIMIT,
    }),
  ]);

  return {
    assignedToUserId: lead.assignedToUserId,
    lead: {
      id: lead.id,
      name: lead.name,
      countryCode: lead.countryCode,
      stage: lead.stage,
      priority: lead.priority,
      address: lead.address,
      zone: lead.zone,
      businessType: lead.businessType,
      source: lead.source,
      dataSource: lead.dataSource,
      createdVia: lead.createdVia,
      planProposed: lead.planProposed,
      unitsCount: lead.unitsCount,
      unitNames: lead.unitNames,
      notes: lead.notes,
      lostReason: lead.lostReason,
      nextActionAt: lead.nextActionAt?.toISOString() ?? null,
      lastActivityAt: lead.lastActivityAt?.toISOString() ?? null,
      createdAt: lead.createdAt.toISOString(),
      restaurantId: lead.restaurantId ?? null,
      city: lead.city,
      assignedTo: lead.assignedTo,
      createdBy: lead.createdBy,
    },
    contacts: contacts.map(contact => ({
      id: contact.id,
      name: contact.name,
      role: contact.role,
      phone: contact.phone,
      email: contact.email,
      isPrimary: contact.isPrimary,
      notes: contact.notes,
    })),
    activities: activities.map(activity => ({
      id: activity.id,
      type: activity.type,
      content: activity.content,
      createdAt: activity.createdAt.toISOString(),
      user: activity.user,
    })),
    appointments: appointments.map(appointment => ({
      id: appointment.id,
      title: appointment.title,
      startsAt: appointment.startsAt.toISOString(),
      endsAt: appointment.endsAt.toISOString(),
      notes: appointment.notes ?? null,
      status: appointment.status,
    })),
  };
}
