import { NextResponse } from "next/server";
import { auth } from "@/auth";
import { recordAuditEvent, type AuditKind } from "@/lib/auditLog";
import { rateLimit } from "@/lib/rateLimit";
import { secureApi } from "@/lib/secureApi";
import { hasPanelAccess } from "@/lib/whatsapp/panel/access";
import { PanelError } from "@/lib/whatsapp/panel/errors";

/**
 * Guardia de TODAS las rutas del panel de WhatsApp: sólo el platform_admin
 * dueño del buzón (o cualquiera mientras no haya dueño). El resto —otros
 * administradores, comerciales, comercios— recibe 403 sin más detalle.
 * Las respuestas nunca se cachean: llevan texto de chats y el QR.
 */
export type PanelActor = { userId: string; email: string; role: string };

const NO_STORE = { "Cache-Control": "no-store, max-age=0", Pragma: "no-cache" };

export function json(body: unknown, status = 200) {
  return NextResponse.json(body, { status, headers: NO_STORE });
}

export function fail(code: string, status: number) {
  return json({ error: code }, status);
}

type Handler<P> = (actor: PanelActor, req: Request, params: P) => Promise<Response>;

export function panelRoute<P = Record<string, never>>(handler: Handler<P>) {
  return secureApi(async (req: Request, context?: { params: Promise<P> }) => {
    const session = await auth();
    const user = session?.user;
    if (!user?.id || user.role !== "platform_admin" || !await hasPanelAccess(user.role, user.id)) {
      return fail("forbidden", 403);
    }
    const actor = { userId: user.id, email: user.email ?? "", role: user.role };
    try {
      return await handler(actor, req, context ? await context.params : ({} as P));
    } catch (error) {
      if (error instanceof PanelError) return fail(error.code, error.status);
      throw error;
    }
  });
}

export async function readJson(req: Request): Promise<unknown> {
  return req.json().catch(() => null);
}

export async function limit(actor: PanelActor, bucket: "send" | "bulk") {
  const [max, seconds] = bucket === "send" ? [30, 60] : [20, 60];
  if (!await rateLimit(`wa-panel:${bucket}:${actor.userId}`, max, seconds)) throw new PanelError("rate_limited");
}

/** Auditoría del panel: actor explícito, nunca contenido de mensajes. */
export async function audit(actor: PanelActor, kind: AuditKind, target?: { type: string; id?: string }, after?: Record<string, unknown>) {
  await recordAuditEvent({
    kind, target,
    actor: { userId: actor.userId, email: actor.email, role: actor.role },
    ...(after ? { diff: { after } } : {}),
  });
}
