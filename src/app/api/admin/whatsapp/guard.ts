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
 * Ninguna respuesta se cachea, tampoco los errores ni los 429 del guardia
 * general: llevan texto de chats, el QR o al menos su existencia.
 */
export type PanelActor = { userId: string; email: string; role: string };

const NO_STORE: Record<string, string> = { "Cache-Control": "no-store, max-age=0", Pragma: "no-cache" };
/** Tope del cuerpo de una petición del panel (los datos aprobados caben de sobra). */
export const MAX_BODY_BYTES = 64 * 1024;

export function json(body: unknown, status = 200) {
  return NextResponse.json(body, { status, headers: NO_STORE });
}

export function fail(code: string, status: number, extra?: Record<string, unknown>) {
  return json({ error: code, ...extra }, status);
}

type Handler<P> = (actor: PanelActor, req: Request, params: P) => Promise<Response>;

export function panelRoute<P = Record<string, never>>(handler: Handler<P>) {
  const inner = secureApi(async (req: Request, context?: { params: Promise<P> }) => {
    const session = await auth();
    const user = session?.user;
    if (!user?.id || user.role !== "platform_admin" || !await hasPanelAccess(user.role, user.id)) {
      return fail("forbidden", 403);
    }
    const actor = { userId: user.id, email: user.email ?? "", role: user.role };
    try {
      return await handler(actor, req, context ? await context.params : ({} as P));
    } catch (error) {
      if (error instanceof PanelError) return fail(error.code, error.status, error.fields ? { fields: error.fields } : undefined);
      throw error;
    }
  });
  return async (req: Request, context?: { params: Promise<P> }) => {
    const response = await inner(req, context);
    for (const [key, value] of Object.entries(NO_STORE)) response.headers.set(key, value);
    return response;
  };
}

/**
 * Lee el cuerpo JSON con tope de bytes ANTES de parsear: un cuerpo enorme
 * se corta al pasar el límite, sin cargarlo entero en memoria.
 */
export async function readJson(req: Request): Promise<unknown> {
  const declared = Number(req.headers.get("content-length") ?? "0");
  if (declared > MAX_BODY_BYTES) throw new PanelError("invalid");
  if (!req.body) return null;
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel().catch(() => {});
      throw new PanelError("invalid");
    }
    chunks.push(value);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return null;
  }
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
