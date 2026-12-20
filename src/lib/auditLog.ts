// Audit log helper — los endpoints que mutan estado sensible lo
// invocan al final de la acción. Lee la sesión actual para
// denormalizar actor y arma una línea human-readable que va a la
// columna `summary` (lo que se renderea en /admin/audit).
//
// Diseño:
//   - Por defecto, un fallo se registra y la operación continúa. Los
//     eventos usados como datos del reporte se graban dentro de su transacción.
//   - El `kind` es un slug estable — ver AUDIT_KIND_LABEL más abajo
//     para los actuales. Cuando agregues una acción nueva, añade el
//     kind y su label aquí.
//   - `diff` es opcional. Para acciones simples (toggle, set valor
//     único) basta con `summary`. Para cambios de varios campos
//     (ej: identidad del comercio) conviene guardar before/after.

import { db } from "./db";
import type { Prisma } from "@prisma/client";
import { auth } from "@/auth";

export type AuditKind =
  // Plan + facturación del comercio
  | "membership.plan.update"
  | "membership.payment.record"
  | "membership.suspend"
  | "membership.suspend_held"
  | "membership.debit_confirmed"
  | "membership.debit_possible_duplicate"
  | "membership.unsuspend"
  | "membership.service_mode.update"
  | "membership.pickup.toggle"
  | "membership.pickup.hours.update"
  // Catálogo de planes (plataforma)
  | "plan_catalog.update"
  // Configuración global de la plataforma
  | "platform.kushki_mode.update"
  | "platform.kushki_billing.update"
  // Identidad / config del comercio (operador o admin override)
  | "restaurant.name.update"
  | "restaurant.identity.update"
  | "restaurant.payment_methods.update"
  | "restaurant.staff_policies.update"
  | "restaurant.terminal_business_code.update"
  // Usuarios del comercio
  | "user.create"
  | "user.update"
  | "user.delete"
  // Contraseñas del personal (nunca se guarda la contraseña ni el token)
  | "user.password_set"
  | "user.reset_email"
  | "user.password_change"
  | "user.password_reset"
  | "user.password_reset_request"
  // Orden + items (cancel / comp / walkout)
  | "order.cancel"
  | "order.comp"
  | "order.manual_invoice.open"
  // Link de pago de la factura manual (crear/renovar y enviar por correo)
  | "order.manual_invoice.pay_link.create"
  | "order.manual_invoice.pay_link.email"
  | "order.prebill.print"
  // Tirilla del cierre de turno (por la impresora de caja o en el equipo)
  | "shift.close.print"
  | "order_item.cancel"
  | "order_item.comp"
  | "order_item.move"
  | "order_item.free_line"
  // Factura de una cuenta (tirilla): reimpresión pedida desde el panel
  | "invoice.reprint"
  // Factura emitida ANTES de cobrar ("Imprimir factura" desde la mesa)
  | "invoice.pre_issue"
  // Factura electrónica rechazada / sin confirmar: reenvío con el mismo
  // número, consulta por CUFE y la recuperación en lote del admin.
  | "dian.invoice.resend"
  | "dian.invoice.status_check"
  | "dian.invoice.recovery_batch"
  // Carta: un plato sale o vuelve a la carta (Agotado / Disponible). Lo
  // graban el editor de carta, Archivar y el aviso de agotados al abrir turno.
  | "menu_item.availability.update"
  // Insumos: eliminar del todo uno que nunca tuvo movimientos (el diff
  // guarda nombre, categoría y códigos de barras: la fila ya no existe).
  | "rappi.discard"
  | "rappi.resolve"
  | "ingredient.merge"
  | "ingredient.delete"
  // Configuración → Impresoras → Facturas (impresora elegida / automático)
  | "printer.invoice_settings.update"
  // Grupos
  | "restaurant.create"
  | "restaurant.group.update"
  | "restaurant.country.update"
  | "restaurant.modules.update"
  | "restaurant.data.reset"
  // Eliminar un comercio entero (plataforma: restaurantId null) y bajar su archivo final
  | "restaurant.delete"
  | "restaurant.archive.download"
  // Resolver bloqueos de "Eliminar comercio" desde el diálogo del admin
  | "restaurant.delete_blocker.payments_declined"
  | "restaurant.delete_blocker.payment_links_cancelled"
  | "cash.movement"
  | "cash.shift_base.update"
  // Contabilidad › Impuestos › Retenciones: conceptos del comercio
  | "retention_concept.create"
  | "retention_concept.update"
  | "retention_concept.delete"
  | "group.legal_entity.create"
  | "group.legal_entity.update"
  | "group.legal_entity.delete"
  // CRM
  | "crm.lead.convert"
  | "crm.lead.reassign"
  | "crm.lead.delete"
  | "crm.export"
  // WhatsApp de la plataforma (panel del dueño del buzón). Nunca el texto
  // de los mensajes: sólo qué se hizo y sobre qué chat o cuántos.
  | "whatsapp.link"
  | "whatsapp.unlink"
  | "whatsapp.chat.mode"
  | "whatsapp.chat.bulk"
  | "whatsapp.chat.resume"
  | "whatsapp.chat.allow_contact"
  | "whatsapp.chat.identity_reviewed"
  | "whatsapp.agent.enable"
  | "whatsapp.agent.disable"
  | "whatsapp.chat.exclude"
  | "whatsapp.chat.include"
  | "whatsapp.proposal.approve"
  | "whatsapp.proposal.reject"
  | "whatsapp.settings.update"
  | "whatsapp.followup.resume"
  // Suscripción del operador (débito automático)
  | "subscription.activate"
  | "subscription.cancel"
  | "subscription.card.update"
  | "subscription.charge.recurring"
  | "subscription.charge.failed"
  // Clientes de facturación: altas y cambios (Clientes y "Recordar mis
  // datos" de la factura personalizada). Sin valores: sólo qué campos.
  | "billing_customer.create"
  | "billing_customer.update"
  | "billing_customer.self_service.create"
  | "billing_customer.self_service.update"
  | "billing_customer.remember_opt_out"
  | "billing_customer.saved_use"
  // Catch-all para events nuevos no listados (no rompe el type pero
  // empuja a registrar el kind correcto). Usar con moderación.
  | (string & {});

const AUDIT_KIND_LABEL: Record<string, string> = {
  "membership.plan.update": "Cambió plan",
  "membership.payment.record": "Registró pago",
  "membership.suspend": "Suspendió comercio",
  "membership.suspend_held": "Suspensión aplazada por débito automático sin confirmar",
  "membership.debit_confirmed": "Confirmó el débito automático",
  "membership.debit_possible_duplicate": "Posible cobro duplicado de la mensualidad",
  "membership.unsuspend": "Reactivó comercio",
  "membership.service_mode.update": "Cambió modo de servicio",
  "membership.pickup.toggle": "Cambió pedido anticipado",
  "membership.pickup.hours.update": "Cambió horario de pickup",
  "plan_catalog.update": "Editó plan",
  "platform.kushki_mode.update": "Cambió modo Kushki",
  "platform.kushki_billing.update": "Actualizó credenciales de cobro",
  "restaurant.name.update": "Cambió nombre del comercio",
  "restaurant.identity.update": "Editó identidad",
  "restaurant.payment_methods.update": "Editó medios de pago",
  "restaurant.staff_policies.update": "Editó políticas de staff",
  "restaurant.terminal_business_code.update": "Cambió la llave del datáfono",
  "restaurant.reservations.update": "Editó configuración de reservas",
  "user.create": "Creó usuario",
  "user.update": "Editó usuario",
  "user.delete": "Borró usuario",
  "user.password_set": "Fijó la contraseña de un usuario",
  "user.reset_email": "Envió enlace de restablecimiento",
  "user.password_change": "Cambió su contraseña",
  "user.password_reset": "Restableció su contraseña con un enlace",
  "user.password_reset_request": "Pidió restablecer la contraseña",
  "order.cancel": "Canceló orden",
  "order.comp": "No cobró la cuenta",
  "order.manual_invoice.open": "Abrió factura manual",
  "order.manual_invoice.pay_link.create": "Creó link de pago de factura manual",
  "order.manual_invoice.pay_link.email": "Envió link de pago de factura manual por correo",
  "order.prebill.print": "Imprimió precuenta",
  "shift.close.print": "Imprimió el cierre de turno",
  "order_item.cancel": "Canceló plato",
  "order_item.comp": "No cobró plato",
  "order_item.move": "Movió plato de mesa",
  "order_item.serve_all": "Sirvió todo el tablero",
  "order_item.free_line": "Agregó línea libre",
  "invoice.reprint": "Reimprimió factura",
  "invoice.pre_issue": "Emitió la factura antes de cobrar",
  "dian.invoice.resend": "Reenvió una factura a la DIAN",
  "dian.invoice.status_check": "Consultó una factura en la DIAN",
  "dian.invoice.recovery_batch": "Recuperó facturas DIAN en lote",
  "menu_item.availability.update": "Cambió disponibilidad de un plato",
  "ingredient.delete": "Eliminó un insumo",
  "printer.invoice_settings.update": "Cambió la impresión de facturas",
  "restaurant.create": "Creó restaurante",
  "restaurant.group.update": "Cambió grupo del comercio",
  "restaurant.country.update": "Cambió país del comercio",
  "restaurant.modules.update": "Cambió módulos ERP del comercio",
  "restaurant.data.reset": "Borró datos del comercio",
  "restaurant.delete": "Eliminó el comercio",
  "restaurant.archive.download": "Descargó el archivo de un comercio eliminado",
  "restaurant.delete_blocker.payments_declined": "Anuló cobros pendientes para eliminar un comercio",
  "restaurant.delete_blocker.payment_links_cancelled": "Anuló links de pago para eliminar un comercio",
  "cash.movement": "Movimiento de caja",
  "cash.shift_base.update": "Editó base de turno",
  "retention_concept.create": "Creó un concepto de retención",
  "retention_concept.update": "Editó un concepto de retención",
  "retention_concept.delete": "Borró un concepto de retención",
  "group.legal_entity.create": "Creó razón social",
  "group.legal_entity.update": "Editó razón social",
  "group.legal_entity.delete": "Borró razón social",
  "crm.lead.convert": "Convirtió lead en restaurante",
  "crm.lead.reassign": "Reasignó lead",
  "crm.lead.delete": "Eliminó lead",
  "crm.export": "Exportó leads CRM",
  "whatsapp.link": "Pidió vincular WhatsApp",
  "whatsapp.unlink": "Desvinculó WhatsApp",
  "whatsapp.chat.mode": "Cambió el modo del agente en un chat",
  "whatsapp.chat.bulk": "Acción masiva sobre chats de WhatsApp",
  "whatsapp.chat.resume": "Reanudó el agente en un chat",
  "whatsapp.chat.allow_contact": "Permitió volver a contactar un chat de WhatsApp",
  "whatsapp.chat.identity_reviewed": "Revisó el cambio de identidad de un chat de WhatsApp",
  "whatsapp.agent.enable": "Encendió el agente de WhatsApp",
  "whatsapp.agent.disable": "Apagó el agente de WhatsApp",
  "whatsapp.chat.exclude": "Excluyó un chat de WhatsApp",
  "whatsapp.chat.include": "Volvió a incluir un chat de WhatsApp",
  "whatsapp.proposal.approve": "Aprobó un mensaje propuesto",
  "whatsapp.proposal.reject": "Descartó un mensaje propuesto",
  "whatsapp.settings.update": "Cambió los ajustes del agente de WhatsApp",
  "whatsapp.followup.resume": "Reanudó los seguimientos de WhatsApp",
  "subscription.activate": "Activó débito automático",
  "subscription.cancel": "Canceló débito automático",
  "subscription.card.update": "Actualizó tarjeta de débito",
  "subscription.charge.recurring": "Cobro recurrente aprobado",
  "subscription.charge.failed": "Cobro recurrente fallido",
  "billing_customer.create": "Creó cliente de facturación",
  "billing_customer.update": "Editó cliente de facturación",
  "billing_customer.self_service.create": "Guardó datos de factura de un cliente (autoservicio)",
  "billing_customer.self_service.update": "Actualizó datos de factura de un cliente (autoservicio)",
  "billing_customer.remember_opt_out": "El cliente pidió no recordar sus datos de factura",
  "billing_customer.saved_use": "Factura con datos guardados del cliente",
};

export function labelForKind(kind: string): string {
  return AUDIT_KIND_LABEL[kind] ?? kind;
}

export type AuditDiff = {
  before?: Record<string, unknown>;
  after?: Record<string, unknown>;
};

export type AuditTarget = {
  type: string; // "restaurant" | "plan" | "user" | "membership_payment" ...
  id?: string;
};

export type RecordAuditArgs = {
  kind: AuditKind;
  // Comercio afectado. Null/undefined para acciones a nivel
  // plataforma (ej: editar catálogo de planes).
  restaurantId?: string | null;
  target?: AuditTarget;
  // Texto human-readable. Si no se pasa, se usa el label del kind.
  summary?: string;
  diff?: AuditDiff;
  // Override del actor — útil cuando la acción es disparada por un
  // cron del sistema y no hay sesión. La mayoría de los callers no
  // lo pasan y el helper lee la sesión.
  actor?: {
    userId?: string | null;
    email: string;
    role: string;
  };
};

/** Con tx, el evento y la operación se confirman juntos. Sin tx se conserva
 * la auditoría best-effort posterior al commit de los demás callers. */
export async function recordAuditEvent(args: RecordAuditArgs, tx?: Prisma.TransactionClient): Promise<void> {
  try {
    let actorUserId: string | null = args.actor?.userId ?? null;
    let actorEmail: string = args.actor?.email ?? "";
    let actorRole: string = args.actor?.role ?? "system";

    if (!args.actor) {
      const session = await auth();
      if (session?.user) {
        actorUserId = session.user.id ?? null;
        actorEmail = session.user.email ?? "";
        actorRole = session.user.role ?? "unknown";
      } else {
        // Sin sesión y sin override — marcamos como system. Esto
        // sólo debería pasar en crons.
        actorEmail = "system";
        actorRole = "system";
      }
    }

    const summary = args.summary ?? labelForKind(args.kind);
    await (tx ?? db).auditEvent.create({
      data: {
        actorUserId,
        actorEmail,
        actorRole,
        restaurantId: args.restaurantId ?? null,
        kind: args.kind,
        targetType: args.target?.type ?? null,
        targetId: args.target?.id ?? null,
        summary,
        diff: args.diff
          ? (args.diff as unknown as object)
          : undefined,
      },
    });
  } catch (err) {
    if (tx) throw err;
    console.error("[auditLog] failed to record event", args.kind, err);
  }
}

/**
 * Helper para listar eventos con filtros — consumido por la página
 * /admin/audit y por la sub-sección "actividad reciente" del
 * detalle de un restaurante.
 */
export async function listAuditEvents(opts: {
  restaurantId?: string;
  kind?: string | { not: string };
  actorEmail?: string;
  since?: Date;
  until?: Date;
  limit?: number;
}) {
  return db.auditEvent.findMany({
    where: {
      ...(opts.restaurantId !== undefined && {
        restaurantId: opts.restaurantId,
      }),
      ...(opts.kind && { kind: opts.kind }),
      ...(opts.actorEmail && { actorEmail: opts.actorEmail }),
      ...(opts.since || opts.until
        ? {
            occurredAt: {
              ...(opts.since && { gte: opts.since }),
              ...(opts.until && { lte: opts.until }),
            },
          }
        : {}),
    },
    orderBy: { occurredAt: "desc" },
    take: Math.min(opts.limit ?? 100, 500),
    include: {
      restaurant: {
        select: { id: true, name: true, slug: true },
      },
    },
  });
}
