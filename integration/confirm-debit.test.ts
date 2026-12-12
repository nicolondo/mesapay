// Confirmar a mano el débito automático que Kushki ya cobró: el webhook de
// suscripción nunca llegó en producción y el comercio quedó «vencido» con el
// dinero ya debitado. Esta prueba recrea el caso REAL de Son & Melona del
// 2026-12-06 (ticket 821796556048481066, $1.500.000) y cada uno de los casos
// con los que la revisión tumbó la primera versión.
import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Role } from "@prisma/client";
import { db } from "@/lib/db";
import { unconfirmedDebitAt } from "@/lib/membership";
import { addMonthsIso, applyRecurringCharge, confirmUnconfirmedDebit } from "@/lib/billing/subscription";
import { debitTicketsElsewhere, duplicateDebitSignals } from "@/lib/billing/duplicateDebits";
import { POST as membership } from "@/app/api/admin/membership/[id]/route";

const h = vi.hoisted(() => ({ role: "platform_admin" as Role, email: "admin@mesapay.test", audit: vi.fn(), secret: "secreto-de-prueba" }));
const m = vi.hoisted(() => ({ send: vi.fn(async () => true), render: vi.fn(async () => ({ subject: "", html: "", text: "" })) }));
vi.mock("@/lib/mailer", () => ({ renderMembershipReminderEmail: m.render, sendEmail: m.send }));
vi.mock("@/auth", () => ({ auth: async () => ({ user: { id: "u1", role: h.role, email: h.email } }) }));
vi.mock("@/lib/rateLimit", () => ({ rateLimit: async () => true }));
// `secureApi` trata como «cara» cualquier ruta cuyo texto contenga «ocr»,
// «import» o «insights» —el id del comercio incluido— y entonces pide el
// contexto activo, que lee cookies. Aquí no hay petición de Next que las
// provea, así que se simula igual que la sesión y el límite de peticiones.
vi.mock("@/lib/activeRestaurant", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/activeRestaurant")>()),
  getActiveContext: async () => ({
    session: { user: { id: "u1", role: h.role, email: h.email } },
    restaurantId: null,
    impersonating: false,
    groupId: null,
  }),
}));
vi.mock("@/lib/platformConfig", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/platformConfig")>()),
  getBillingWebhookSecret: async () => h.secret,
}));
vi.mock("@/lib/auditLog", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/auditLog")>()),
  recordAuditEvent: h.audit,
}));

const url = new URL(process.env.DATABASE_URL ?? "postgresql://localhost/invalid");
if (!["localhost", "127.0.0.1"].includes(url.hostname) || !/^\/mesapay_.*(?:test|validation)$/.test(url.pathname)) {
  throw new Error("Isolated local database required");
}

// Un ticket identifica UN cobro en toda la plataforma, así que cada comercio
// de la prueba lleva el suyo (salvo donde el caso exige repetirlo a propósito).
let serie = 0;
const corrida = String(Math.floor(Math.random() * 90_000) + 10_000);
// El prefijo de la corrida evita que dos ejecuciones se pisen los tickets.
// La limpieza NO los usa: borra por los IDs que de verdad creó, porque un
// prefijo puede coincidir con el de otro archivo y llevarse una fila ajena.
const nuevoTicket = () => `70${corrida}${String(++serie).padStart(11, "0")}`;
const ticketDe = new Map<string, string>();
// El caso real fue el cobro del 6-dic-2026 con período nuevo al 6-ene-2027.
// Los escenarios se construyen RELATIVOS a HOY para que el archivo dé el mismo
// resultado el día que se corra: con fechas fijas, en febrero de 2027 el ciclo
// «vencido hace cinco días» pasaba a estar vencido hace dos meses y once
// pruebas cambiaban de rama. El reloj NO se toca, así las fechas que pone
// Postgres (`createdAt`) y las que pone JS siguen siendo del mismo día.
const dia = 86_400_000;
const hoyUtc = Math.floor(Date.now() / dia) * dia;
const diasDeHoy = (n: number) => new Date(hoyUtc + n * dia);
/** La misma aritmética del webhook: clampa el día si el mes destino es corto. */
const mesesDesde = (from: Date, meses: number) => new Date(`${addMonthsIso(from, meses)}T00:00:00.000Z`);
/** El ciclo vencido: el 6-dic visto el 11-dic. */
const PERIOD_END = diasDeHoy(-5);
const NEXT_PERIOD_END = mesesDesde(PERIOD_END, 1);
/** Un período holgadamente por delante del ciclo (el 20-ene del caso real). */
const CUBIERTO = diasDeHoy(40);
const AMOUNT = 150_000_000;
const tenants: string[] = [];
/** Pagos que este archivo crea directamente (sin ticket): también se borran. */
const pagosFixture: string[] = [];
/**
 * Filas de comercios que la prueba ELIMINA: hay que recogerlas antes, porque
 * `onDelete: SetNull` las deja huérfanas y la limpieza por `restaurantId` ya
 * no las encontraría. Nunca se borra por `providerRef`: un prefijo de corrida
 * puede coincidir con el de otro archivo y llevarse una fila ajena.
 */
const pagosHuerfanos: string[] = [];
const eventosHuerfanos: string[] = [];
async function eliminarComercio(id: string) {
  const pagos = await db.membershipPayment.findMany({ where: { restaurantId: id }, select: { id: true } });
  const eventos = await db.kushkiWebhookEvent.findMany({ where: { restaurantId: id }, select: { eventId: true } });
  pagosHuerfanos.push(...pagos.map((p) => p.id));
  eventosHuerfanos.push(...eventos.map((e) => e.eventId));
  await db.restaurant.delete({ where: { id } });
}

const call = (id: string, body: unknown) =>
  membership(
    new Request("http://localhost/api/admin/membership/" + id, {
      method: "POST", headers: { host: "localhost", "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ id }) },
  );
/**
 * Confirma como lo hace la ficha: mandando el ciclo que esa pantalla mostró.
 * `expectedCycleAt` es obligatorio, así que leerlo aquí es parte del flujo.
 */
async function confirm(id: string, ticketNumber?: string, expectedCycleAt?: string) {
  // Lo que mostraría la pantalla. Si el comercio no tiene suscripción o ciclo,
  // la ficha no enseñaría la sección: mandamos el ciclo de siempre para llegar
  // igualmente al servidor y ver qué responde.
  const actual = await db.billingSubscription.findUnique({ where: { restaurantId: id } });
  const ciclo = expectedCycleAt ?? actual?.nextChargeAt?.toISOString() ?? PERIOD_END.toISOString();
  return call(id, {
    action: "confirm_debit",
    ticketNumber: ticketNumber ?? ticketDe.get(id)!,
    expectedCycleAt: ciclo,
  });
}
/** La misma llamada, saltándose la ruta: el ciclo lo lee de la suscripción. */
async function confirmarDirecto(args: { restaurantId: string; providerRef: string; recordedByEmail: string }) {
  const ciclo = (await sub(args.restaurantId)).nextChargeAt!;
  return confirmUnconfirmedDebit({ ...args, expectedCycleAt: ciclo });
}

/** El comercio real: débito sano, período vencido y cobro sin confirmar. */
async function tenant(overrides: {
  suspended?: boolean; periodEndsAt?: Date | null; nextChargeAt?: Date | null;
  status?: string; failedAttempts?: number; canceledAt?: Date | null; kushkiSubscriptionId?: string | null;
  subscription?: boolean; amountCents?: number;
  walletTrackingKey?: string | null; walletTrackingMode?: string | null;
} = {}) {
  const restaurant = await db.restaurant.create({ data: {
    name: "Son & Melona", slug: randomUUID(), plan: "pro", monthlyPriceCents: AMOUNT,
    periodEndsAt: overrides.periodEndsAt === undefined ? PERIOD_END : overrides.periodEndsAt,
    suspended: overrides.suspended ?? false,
    lastReminderKind: "overdue", lastReminderSentAt: diasDeHoy(-3),
  } });
  tenants.push(restaurant.id);
  ticketDe.set(restaurant.id, nuevoTicket());
  if (overrides.subscription !== false) {
    await db.billingSubscription.create({ data: {
      restaurantId: restaurant.id, amountCents: overrides.amountCents ?? AMOUNT, currency: "COP",
      status: overrides.status ?? "active", failedAttempts: overrides.failedAttempts ?? 0,
      canceledAt: overrides.canceledAt ?? null,
      kushkiSubscriptionId: overrides.kushkiSubscriptionId === undefined
        ? `sub_${restaurant.id}` : overrides.kushkiSubscriptionId,
      nextChargeAt: overrides.nextChargeAt === undefined ? PERIOD_END : overrides.nextChargeAt,
      walletTrackingKey: overrides.walletTrackingKey ?? null,
      walletTrackingMode: (overrides.walletTrackingMode ?? null) as never,
      plan: "pro", cardBrand: "visa", cardLast4: "4242",
    } });
  }
  return restaurant.id;
}

/** Crea un pago de fixture y lo apunta para borrarlo aunque su comercio ya no esté. */
async function pagoFixture(data: Parameters<typeof db.membershipPayment.create>[0]["data"]) {
  const row = await db.membershipPayment.create({ data });
  pagosFixture.push(row.id);
  return row;
}

const read = (id: string) => db.restaurant.findUniqueOrThrow({ where: { id } });
const sub = (id: string) => db.billingSubscription.findUniqueOrThrow({ where: { restaurantId: id } });
const payments = (id: string) => db.membershipPayment.findMany({ where: { restaurantId: id }, orderBy: { createdAt: "asc" } });
/**
 * Todo lo que la acción podría tocar, para comparar antes y después: «no
 * escribe nada» hay que comprobarlo tabla por tabla, no sólo en los pagos.
 */
const retrato = async (id: string) => ({
  comercio: await read(id),
  suscripcion: await db.billingSubscription.findUnique({ where: { restaurantId: id } }),
  pagos: await payments(id),
  eventos: await db.kushkiWebhookEvent.findMany({ where: { restaurantId: id }, orderBy: { eventId: "asc" } }),
  comisiones: await db.commissionEntry.findMany({ where: { restaurantId: id }, orderBy: { id: "asc" } }),
});
/** El webhook por su RUTA HTTP, con la firma que exige Kushki. */
async function webhookRoute(restaurantId: string, ticketNumber: string) {
  const { POST } = await import("@/app/api/webhooks/kushki-subscription/route");
  const sub = await db.billingSubscription.findUniqueOrThrow({ where: { restaurantId } });
  const body = JSON.stringify({
    name: "succesfullCharge",
    event: { subscriptionId: sub.kushkiSubscriptionId, ticketNumber },
  });
  const id = String(Date.now());
  const { createHmac } = await import("node:crypto");
  const signature = createHmac("sha256", h.secret).update(`${body}.${id}`).digest("hex");
  return (POST as (r: Request) => Promise<Response>)(new Request("http://localhost/api/webhooks/kushki-subscription", {
    method: "POST",
    headers: { host: "localhost", "content-type": "application/json",
      "x-kushki-id": id, "x-kushki-signature": signature },
    body,
  }));
}

/** El webhook REAL de Kushki, por la misma puerta que usa la ruta. */
const webhook = (id: string, providerRef: string) => applyRecurringCharge({
  restaurantId: id, amountCents: AMOUNT, currency: "COP", providerRef,
  periodStart: new Date(), periodEnd: mesesDesde(NEXT_PERIOD_END, 1),
});

beforeEach(() => { vi.clearAllMocks(); h.role = "platform_admin"; h.email = "admin@mesapay.test"; });
afterAll(async () => {
  // SÓLO por IDs que este archivo creó de verdad: los suyos, los que insertó
  // a mano y los que recogió antes de eliminar un comercio. Borrar por
  // `providerRef` podía llevarse la fila de otro si los prefijos coincidían.
  await db.membershipPayment.deleteMany({
    where: { OR: [{ id: { in: [...pagosFixture, ...pagosHuerfanos] } }, { restaurantId: { in: tenants } }] },
  });
  await db.kushkiWebhookEvent.deleteMany({
    where: { OR: [{ eventId: { in: eventosHuerfanos } }, { restaurantId: { in: tenants } }] },
  });
  await db.auditEvent.deleteMany({ where: { restaurantId: { in: tenants } } });
  await db.restaurant.deleteMany({ where: { id: { in: tenants } } });
  await db.$disconnect();
});

describe("confirmar el débito automático ya cobrado", () => {
  it("registra el ticket como cobro recurrente, corre el período y apaga la alerta", async () => {
    const id = await tenant();
    // En producción fue el ticket 821796556048481066 ($1.500.000); aquí lleva
    // el prefijo de la corrida para no pisar filas de nadie.
    const ticket = ticketDe.get(id)!;
    const now = new Date();
    expect(unconfirmedDebitAt(await sub(id), now)).toEqual(PERIOD_END);

    const res = await confirm(id);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      ok: true, status: "extended",
      periodEndsAt: NEXT_PERIOD_END.toISOString(), amountCents: AMOUNT,
    });

    expect(await payments(id)).toEqual([expect.objectContaining({
      method: "kushki_card", kind: "recurring", providerRef: ticket, amountCents: AMOUNT,
      currency: "COP", recordedByEmail: "admin@mesapay.test",
      periodStart: PERIOD_END, periodEnd: NEXT_PERIOD_END,
    })]);
    expect(await read(id)).toMatchObject({
      periodEndsAt: NEXT_PERIOD_END, suspended: false, lastReminderKind: null, lastReminderSentAt: null,
    });
    expect(await sub(id)).toMatchObject({
      status: "active", failedAttempts: 0, nextChargeAt: NEXT_PERIOD_END, currentPeriodEnd: NEXT_PERIOD_END,
    });
    // La alerta «cobro automático sin confirmar» del panel se apaga.
    expect(unconfirmedDebitAt(await sub(id), now)).toBeNull();
    expect(h.audit).toHaveBeenCalledWith(expect.objectContaining({
      kind: "membership.debit_confirmed", restaurantId: id,
      summary: expect.stringContaining(ticket),
    }));
  });

  it("confirmar dos veces el mismo ticket no extiende dos veces", async () => {
    const id = await tenant();
    expect((await confirm(id)).status).toBe(200);
    const after = await read(id);

    const again = await confirm(id);
    expect(again.status).toBe(200);
    expect(await again.json()).toMatchObject({ ok: true, status: "duplicate" });
    expect(await payments(id)).toHaveLength(1);
    expect(await read(id)).toMatchObject({ periodEndsAt: after.periodEndsAt });
  });

  it("dos confirmaciones a la vez: la deduplicación de la transacción sólo deja pasar una", async () => {
    const id = await tenant();
    const once = () => confirmarDirecto({
      restaurantId: id, providerRef: ticketDe.get(id)!, recordedByEmail: "admin@mesapay.test",
    });
    // Sin pasar por la comprobación previa del endpoint: lo que separa a las
    // dos es el bloqueo de fila + el chequeo de ticket DENTRO de la transacción.
    const [a, b] = await Promise.all([once(), once()]);
    expect([a.status, b.status].sort()).toEqual(["duplicate", "extended"]);
    expect(await payments(id)).toHaveLength(1);
    expect(await read(id)).toMatchObject({ periodEndsAt: NEXT_PERIOD_END });
  });

  it("un comercio suspendido se reactiva al confirmar", async () => {
    const id = await tenant({ suspended: true });
    expect((await confirm(id)).status).toBe(200);
    expect(await read(id)).toMatchObject({ suspended: false, periodEndsAt: NEXT_PERIOD_END });
  });

  it.each([
    ["una transferencia del mismo importe", AMOUNT],
    // Sin «$0» en la etiqueta: vitest trata `$0` como un marcador de posición.
    ["una cortesía sin importe", 0],
  ] as const)("con el período ya cubierto por %s: 409 `cycle_covered` y NINGUNA tabla cambia", async (_label, amountCents) => {
    // La acción confirma SÓLO el caso limpio. De quién es el dinero cuando el
    // período ya está cubierto no se pregunta aquí: esa pregunta abría más
    // casos de los que cerraba.
    const id = await tenant({ periodEndsAt: CUBIERTO });
    await pagoFixture({
      restaurantId: id, amountCents, method: "manual_transfer", currency: "COP",
      periodStart: PERIOD_END, periodEnd: CUBIERTO, recordedByEmail: "admin@mesapay.test",
    });
    const antes = await retrato(id);

    const res = await confirm(id);
    expect({ status: res.status, body: await res.json() }).toMatchObject({
      status: 409, body: { error: "cycle_covered", periodEndsAt: CUBIERTO.toISOString() },
    });
    expect(await retrato(id)).toEqual(antes);
  });

  it("cuando esa cobertura vence, el mismo ticket SÍ se puede confirmar y extiende", async () => {
    const id = await tenant({ periodEndsAt: CUBIERTO });
    expect((await confirm(id)).status).toBe(409);
    expect(await payments(id)).toEqual([]);

    vi.setSystemTime(new Date(+CUBIERTO + 5 * dia));
    try {
      expect((await confirm(id)).status).toBe(200);
      expect(await payments(id)).toEqual([expect.objectContaining({
        providerRef: ticketDe.get(id)!, amountCents: AMOUNT,
      })]);
      // base = max(periodEndsAt, ciclo) = la cobertura que acaba de vencer.
      expect(await read(id)).toMatchObject({ periodEndsAt: mesesDesde(CUBIERTO, 1) });
      expect((await sub(id)).nextChargeAt).toEqual(mesesDesde(CUBIERTO, 1));
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ["sin suscripción", { subscription: false }, "no_subscription"],
    ["sin id de Kushki", { kushkiSubscriptionId: "  " }, "no_subscription"],
    ["suscripción cancelada", { canceledAt: PERIOD_END }, "no_unconfirmed_debit"],
    ["con un cobro fallido", { failedAttempts: 1 }, "no_unconfirmed_debit"],
    ["suscripción past_due", { status: "past_due" }, "no_unconfirmed_debit"],
    ["sin cobro pendiente (fecha futura)", { nextChargeAt: diasDeHoy(30) }, "no_unconfirmed_debit"],
    // Sin ciclo no hay nada que comparar: para la pantalla, cambió.
    ["sin fecha de cobro", { nextChargeAt: null }, "cycle_changed"],
  ] as const)("rechaza %s", async (_label, overrides, error) => {
    const id = await tenant(overrides);
    const res = await confirm(id);
    expect({ status: res.status, body: await res.json() }).toMatchObject({ status: 409, body: { error } });
    expect(await payments(id)).toEqual([]);
  });

  it.each([
    ["vacío", ""],
    ["con letras", "8217ABC"],
    ["con espacios", "8217 9655"],
    ["demasiado corto", "123"],
    ["demasiado largo", "1".repeat(41)],
  ] as const)("rechaza un ticket %s", async (_label, ticketNumber) => {
    const id = await tenant();
    const res = await confirm(id, ticketNumber);
    expect(res.status).toBe(400);
    expect(await payments(id)).toEqual([]);
  });

  it("no acepta fecha ni importe: la acción confirma EL cobro programado", async () => {
    const id = await tenant();
    // Aunque alguien los mande en el cuerpo, el esquema no los conoce: el
    // asiento sale del ciclo y del importe pactado.
    const res = await call(id, {
      action: "confirm_debit", ticketNumber: ticketDe.get(id)!,
      expectedCycleAt: PERIOD_END.toISOString(),
      chargedAt: "2099-01-01", amountCents: 1,
    });
    expect(res.status).toBe(200);
    expect(await payments(id)).toEqual([expect.objectContaining({
      amountCents: AMOUNT, periodStart: PERIOD_END, periodEnd: NEXT_PERIOD_END,
    })]);
  });

  it("el cron de recordatorios deja de tratarlo como vencido", async () => {
    // Fijo el ciclo RELATIVO a hoy en vez de tocar el reloj: así el cron cae
    // siempre en el mismo umbral (5 días de vencido) corra el día que corra,
    // y el período nuevo siempre queda en el futuro.
    const vencido = diasDeHoy(-5);
    const id = await tenant({ periodEndsAt: vencido, nextChargeAt: vencido });
    const nuevoFin = mesesDesde(vencido, 1);
    vi.stubEnv("CRON_SECRET", "demo");
    try {
      const { POST: cron } = await import("@/app/api/cron/membership-reminders/route");
      const run = async () => (await (cron as (r: Request) => Promise<Response>)(
        new Request("http://localhost/api/cron/membership-reminders", {
          method: "POST", headers: { host: "localhost", "x-cron-secret": "demo" },
        }),
      )).json();

      const before = await run();
      expect(before.examined).toBeGreaterThan(0);

      expect((await confirm(id)).status).toBe(200);
      const after = await run();
      // Ni vencido ni retenido (#682): el período corre un mes, el
      // recordatorio queda en cero y no vuelve a entrar en ningún umbral.
      expect(await read(id)).toMatchObject({
        suspended: false, periodEndsAt: nuevoFin, lastReminderKind: null, lastReminderSentAt: null,
      });
      expect({ suspended: after.suspended, held: after.held }).toEqual({ suspended: 0, held: 0 });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("solo el administrador de plataforma", async () => {
    const id = await tenant();
    h.role = "operator";
    expect((await confirm(id)).status).toBe(401);
    expect(await payments(id)).toEqual([]);
  });
});

// ——— Los cinco hallazgos de la revisión de f2da9de7 ———
describe("hallazgos de la revisión", () => {
  it("1 · ticket equivocado y webhook con el correcto: dos pagos y un AVISO, sin reescribir nada", async () => {
    // El webhook no puede decidir cuál de los dos sobra (nuestro calendario
    // deriva del de Kushki), así que aplica y deja constancia para revisar.
    const id = await tenant();
    const equivocado = nuevoTicket(), real = nuevoTicket();
    expect((await confirm(id, equivocado)).status).toBe(200);
    const antes = await read(id);

    const res = await webhookRoute(id, real);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, status: "approved" });
    const rows = await payments(id);
    expect(rows).toHaveLength(2);
    // El ticket de la confirmación manual queda INTACTO.
    expect(rows.map((r) => r.providerRef).sort()).toEqual([equivocado, real].sort());
    expect(antes.periodEndsAt!.getTime()).toBeLessThan((await read(id)).periodEndsAt!.getTime());
    expect(h.audit).toHaveBeenCalledWith(expect.objectContaining({
      kind: "membership.debit_possible_duplicate",
      restaurantId: id,
      summary: expect.stringContaining(equivocado),
    }));
  });

  it("1b · dos administradores con tickets distintos en paralelo: uno extiende y el otro queda sin ciclo", async () => {
    const id = await tenant();
    const [a, b] = await Promise.all([
      confirmarDirecto({ restaurantId: id, providerRef: nuevoTicket(), recordedByEmail: "a@mesapay.test" }),
      confirmarDirecto({ restaurantId: id, providerRef: nuevoTicket(), recordedByEmail: "b@mesapay.test" }),
    ]);
    // La segunda ya no ve el ciclo que leyó: el primero lo movió un mes.
    expect([a.status, b.status].sort()).toEqual(["cycle_changed", "extended"]);
    expect(await payments(id)).toHaveLength(1);
    expect(await read(id)).toMatchObject({ periodEndsAt: NEXT_PERIOD_END });
  });

  it("1c · el mismo ticket en dos comercios: el segundo se rechaza", async () => {
    const uno = await tenant();
    const dos = await tenant();
    const repetido = nuevoTicket();
    expect((await confirm(uno, repetido)).status).toBe(200);
    const res = await confirm(dos, repetido);
    expect({ status: res.status, body: await res.json() }).toMatchObject({ status: 409, body: { error: "ticket_in_use" } });
    expect(await payments(dos)).toEqual([]);
    expect(await read(dos)).toMatchObject({ periodEndsAt: PERIOD_END });
  });

  it("1d · el mismo ticket en dos comercios A LA VEZ: sólo uno pasa", async () => {
    const uno = await tenant();
    const dos = await tenant();
    const repetido = nuevoTicket();
    const [a, b] = await Promise.all([
      confirmarDirecto({ restaurantId: uno, providerRef: repetido, recordedByEmail: "a@mesapay.test" }),
      confirmarDirecto({ restaurantId: dos, providerRef: repetido, recordedByEmail: "b@mesapay.test" }),
    ]);
    expect([a.status, b.status].sort()).toEqual(["extended", "ticket_in_use"]);
    expect([...(await payments(uno)), ...(await payments(dos))]).toHaveLength(1);
  });

  it("2 · cobro a las 12:00 UTC: extiende, nunca «already_covered» sin pago previo", async () => {
    const mediodia = new Date(+PERIOD_END + dia / 2);
    const id = await tenant({ periodEndsAt: mediodia, nextChargeAt: mediodia });
    const res = await confirm(id);
    expect(await res.json()).toMatchObject({ ok: true, status: "extended" });
    // El ciclo se decide entre dos fechas de la base, no con una digitada. El
    // mes se suma con `addMonthsIso` (la misma aritmética del webhook), que
    // trabaja en días: el período nuevo cierra a medianoche UTC.
    expect(await read(id)).toMatchObject({ periodEndsAt: NEXT_PERIOD_END });
    expect(await payments(id)).toHaveLength(1);
    expect(unconfirmedDebitAt(await sub(id), new Date())).toBeNull();
  });

  it("3 · importe de la suscripción en 0: rechazo sin asiento", async () => {
    const id = await tenant({ amountCents: 0 });
    const res = await confirm(id);
    expect({ status: res.status, body: await res.json() }).toMatchObject({ status: 409, body: { error: "invalid_amount" } });
    expect(await payments(id)).toEqual([]);
    expect(await read(id)).toMatchObject({ periodEndsAt: PERIOD_END, suspended: false });
  });

  it("3b · sin periodEndsAt: la base es el cobro programado, no una fecha libre", async () => {
    const id = await tenant({ periodEndsAt: null });
    expect((await confirm(id)).status).toBe(200);
    expect(await read(id)).toMatchObject({ periodEndsAt: NEXT_PERIOD_END });
    expect(await payments(id)).toEqual([expect.objectContaining({ periodStart: PERIOD_END, periodEnd: NEXT_PERIOD_END })]);
  });

  it("4 · cancelación concurrente: la confirmación la ve y no crea el pago", async () => {
    const id = await tenant();
    // Cancelar mientras la confirmación espera el bloqueo del comercio.
    const barrier = db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Restaurant" WHERE id = ${id} FOR UPDATE`;
      await tx.billingSubscription.update({
        where: { restaurantId: id }, data: { status: "canceled", canceledAt: new Date() },
      });
      // Soltar el bloqueo sólo cuando la confirmación ya esté esperándolo.
      await expect.poll(async () => {
        const [row] = await tx.$queryRaw<{ waiting: boolean }[]>`
          SELECT EXISTS (SELECT FROM pg_locks WHERE NOT granted AND locktype = 'transactionid'
            AND transactionid = pg_current_xact_id()::text::xid) AS waiting`;
        return row.waiting;
      }, { timeout: 8_000, interval: 50 }).toBe(true);
    }, { timeout: 15_000 });
    const pending = confirmarDirecto({ restaurantId: id, providerRef: ticketDe.get(id)!, recordedByEmail: "a@mesapay.test" });
    await barrier;

    expect(await pending).toMatchObject({ status: "no_unconfirmed_debit" });
    expect(await payments(id)).toEqual([]);
    expect(await read(id)).toMatchObject({ periodEndsAt: PERIOD_END });
    expect(await sub(id)).toMatchObject({ status: "canceled" });
  });

  it("5 · copia el seguimiento de wallet que la suscripción ya tiene verificado", async () => {
    const id = await tenant({ walletTrackingKey: "plataforma-co", walletTrackingMode: "production" });
    expect((await confirm(id)).status).toBe(200);
    expect(await payments(id)).toEqual([expect.objectContaining({
      walletTrackingKey: "plataforma-co", walletTrackingMode: "production",
    })]);
  });

  it("5b · sin seguimiento en la suscripción, el asiento queda sin él (y no se le pregunta a Kushki)", async () => {
    const id = await tenant();
    expect((await confirm(id)).status).toBe(200);
    expect(await payments(id)).toEqual([expect.objectContaining({
      walletTrackingKey: null, walletTrackingMode: null,
    })]);
  });
});

// ——— Bloqueantes de la revisión de 8d8b60d1 ———
describe("B1 · la cobertura del ciclo", () => {
  it("estado real de `activate`: vence a las 15:30Z y el cobro es a las 00:00Z del mismo día", async () => {
    // `activate` deja `nextChargeAt` a medianoche UTC del día de `periodEndsAt`,
    // que casi siempre tiene hora: `periodEndsAt > cycleAt` sería verdadero el
    // mismo día y el comercio se quedaría vencido y sin pago.
    const vence = new Date(+PERIOD_END + 15.5 * 60 * 60 * 1000);
    const ciclo = PERIOD_END;
    const id = await tenant({ periodEndsAt: vence, nextChargeAt: ciclo, suspended: true });
    const res = await confirm(id);
    expect(await res.json()).toMatchObject({ ok: true, status: "extended" });
    expect(await payments(id)).toHaveLength(1);
    expect(await read(id)).toMatchObject({ periodEndsAt: NEXT_PERIOD_END, suspended: false });
    expect(unconfirmedDebitAt(await sub(id), new Date())).toBeNull();
  });

  it("con el período dos meses ANTES del ciclo, extiende desde el ciclo y nextChargeAt nunca retrocede", async () => {
    const id = await tenant({ periodEndsAt: mesesDesde(PERIOD_END, -2) });
    const antes = (await sub(id)).nextChargeAt!;
    expect((await confirm(id)).status).toBe(200);
    // base = max(periodEndsAt, cycleAt) = el ciclo → un mes desde el 6-dic.
    expect(await read(id)).toMatchObject({ periodEndsAt: NEXT_PERIOD_END });
    const despues = (await sub(id)).nextChargeAt!;
    expect(despues.getTime()).toBeGreaterThan(antes.getTime());
  });

  it("período que pasa del ciclo por más de 48 h pero YA venció: extiende", async () => {
    const ciclo = new Date(Date.now() - 40 * dia);
    const vence = new Date(Date.now() - 10 * dia);
    const id = await tenant({ periodEndsAt: vence, nextChargeAt: ciclo });
    expect(await (await confirm(id)).json()).toMatchObject({ ok: true, status: "extended" });
    expect(await payments(id)).toHaveLength(1);
  });
});

describe("B2b · un ticket registrado en OTRO comercio no descarta el cobro", () => {
  it("a · confirmado a mano en B, el webhook de Kushki lo trae para A: A cobra y los dos quedan avisados", async () => {
    // Alguien pegó en B el ticket de A. El webhook viene FIRMADO y resuelve la
    // suscripción, así que manda él: A no puede quedarse cobrado y sin pago.
    const a = await tenant();
    const b = await tenant();
    const ticket = nuevoTicket();
    expect((await confirm(b, ticket)).status).toBe(200);
    const bAntes = await read(b);
    const bPagos = await payments(b);

    const res = await webhookRoute(a, ticket);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, status: "approved" });
    // A cobra y extiende.
    expect(await payments(a)).toEqual([expect.objectContaining({ providerRef: ticket, recordedByEmail: "kushki-webhook" })]);
    expect((await read(a)).periodEndsAt!.getTime()).toBeGreaterThan(Date.now());
    // B queda INTACTO: ni un dato suyo se toca.
    expect(await payments(b)).toEqual(bPagos);
    expect(await read(b)).toMatchObject({ periodEndsAt: bAntes.periodEndsAt });
    // Y los dos comercios quedan avisados para que alguien lo revise.
    const avisos = h.audit.mock.calls
      .map(([x]) => x)
      .filter((x) => x.kind === "membership.debit_possible_duplicate");
    expect(avisos.map((x) => x.restaurantId).sort()).toEqual([a, b].sort());
    for (const aviso of avisos) expect(aviso.summary).toContain(ticket);
  });

  it("c · el mismo ticket dos veces por webhook en el MISMO comercio sigue siendo duplicado", async () => {
    const a = await tenant();
    const ticket = nuevoTicket();
    expect(await webhook(a, ticket)).toMatchObject({ status: "applied" });
    const antes = await read(a);
    expect(await webhook(a, ticket)).toMatchObject({ status: "duplicate" });
    expect(await payments(a)).toHaveLength(1);
    expect(await read(a)).toMatchObject({ periodEndsAt: antes.periodEndsAt });
  });
});

describe("B2d · las huellas de un comercio ELIMINADO siguen contando", () => {
  // `MembershipPayment` y `KushkiWebhookEvent` son `onDelete: SetNull`: al
  // borrar el comercio su `restaurantId` queda nulo, pero el ticket sigue
  // usado. Confundir «no hay fila» con «la fila es de un borrado» duplica
  // el ingreso de la plataforma.
  // `eliminarComercio` recoge sus filas ANTES de borrarlo: después quedan
  // huérfanas (restaurantId null) y la limpieza ya no las encontraría.

  it("tras eliminar el comercio que lo confirmó, el ticket NO se puede volver a usar", async () => {
    const x = await tenant();
    const ticket = nuevoTicket();
    expect((await confirm(x, ticket)).status).toBe(200);
    await eliminarComercio(x);
    expect(await db.membershipPayment.count({ where: { providerRef: ticket } })).toBe(1);

    const y = await tenant();
    const res = await confirm(y, ticket);
    expect({ status: res.status, body: await res.json() }).toMatchObject({ status: 409, body: { error: "ticket_in_use" } });
    expect(await payments(y)).toEqual([]);
    // Y sobre todo: un solo pago con ese ticket en toda la plataforma.
    expect(await db.membershipPayment.count({ where: { providerRef: ticket } })).toBe(1);
  });

  it("el webhook SÍ aplica aunque el ticket venga de un comercio eliminado, y avisa", async () => {
    const x = await tenant();
    const ticket = nuevoTicket();
    expect((await confirm(x, ticket)).status).toBe(200);
    await eliminarComercio(x);

    const a = await tenant();
    const res = await webhookRoute(a, ticket);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, status: "approved" });
    expect(await payments(a)).toEqual([expect.objectContaining({ providerRef: ticket })]);
    const avisos = h.audit.mock.calls.map(([v]) => v)
      .filter((v) => v.kind === "membership.debit_possible_duplicate");
    // Sólo en este comercio: el otro ya no existe, y el texto lo dice.
    expect(avisos.map((v) => v.restaurantId)).toEqual([a]);
    expect(avisos[0].summary).toContain("eliminado");
  });
});

describe("B2c · con el ticket en DOS comercios, cada uno ve lo suyo", () => {
  /** Deja T confirmado a mano en B y cobrado por webhook en A. */
  async function enLosDos() {
    const a = await tenant();
    const b = await tenant();
    const ticket = nuevoTicket();
    expect((await confirm(b, ticket)).status).toBe(200);
    expect(await webhook(a, ticket)).toMatchObject({ status: "applied", ticketAlsoIn: b });
    return { a, b, ticket };
  }

  it("Kushki reentrega el webhook de A: duplicado, no un segundo mes", async () => {
    const { a, ticket } = await enLosDos();
    const antes = await read(a);
    // DIRECTO a la librería, saltándose la comprobación previa de la ruta.
    expect(await webhook(a, ticket)).toMatchObject({ status: "duplicate" });
    expect(await payments(a)).toHaveLength(1);
    expect(await read(a)).toMatchObject({ periodEndsAt: antes.periodEndsAt });
  });

  it("dos entregas SIMULTÁNEAS del webhook de A: exactamente un pago", async () => {
    const a = await tenant();
    const b = await tenant();
    const ticket = nuevoTicket();
    expect((await confirm(b, ticket)).status).toBe(200);
    const [uno, dos] = await Promise.all([webhook(a, ticket), webhook(a, ticket)]);
    expect([uno.status, dos.status].sort()).toEqual(["applied", "duplicate"]);
    expect(await payments(a)).toHaveLength(1);
  });

  it("confirmar T a mano en A cuando ya está en A y en B: «ya estaba», no «en uso»", async () => {
    const { a, ticket } = await enLosDos();
    const res = await confirm(a, ticket);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, status: "duplicate" });
    expect(await payments(a)).toHaveLength(1);
  });
});

describe("C2 · dos fichas abiertas sobre el mismo ciclo", () => {
  it("con DOS ciclos vencidos, las dos ven el de noviembre: sólo una confirma", async () => {
    // Reproducción del revisor: ambas fichas muestran el 6-nov y mandan dos
    // números para ese único cobro. Sin la comprobación del ciclo, la segunda
    // se tomaba como la de diciembre: dos pagos y el período al 6-ene.
    const ciclo = mesesDesde(PERIOD_END, -1);
    const id = await tenant({ periodEndsAt: ciclo, nextChargeAt: ciclo });
    const visto = ciclo.toISOString();
    const [a, b] = await Promise.all([
      call(id, { action: "confirm_debit", ticketNumber: nuevoTicket(), expectedCycleAt: visto }),
      call(id, { action: "confirm_debit", ticketNumber: nuevoTicket(), expectedCycleAt: visto }),
    ]);
    const cuerpos = await Promise.all([a.json(), b.json()]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    expect(cuerpos.map((c) => c.status ?? c.error).sort()).toEqual(["cycle_changed", "extended"]);
    expect(await payments(id)).toHaveLength(1);
    // El período avanza UN mes desde noviembre, no dos.
    expect(await read(id)).toMatchObject({ periodEndsAt: mesesDesde(ciclo, 1) });
  });

  it("el error trae el ciclo nuevo para que la pantalla lo muestre", async () => {
    const ciclo = mesesDesde(PERIOD_END, -1);
    const id = await tenant({ periodEndsAt: ciclo, nextChargeAt: ciclo });
    expect((await call(id, { action: "confirm_debit", ticketNumber: nuevoTicket(), expectedCycleAt: ciclo.toISOString() })).status).toBe(200);
    const res = await call(id, { action: "confirm_debit", ticketNumber: nuevoTicket(), expectedCycleAt: ciclo.toISOString() });
    expect({ status: res.status, body: await res.json() }).toMatchObject({
      status: 409, body: { error: "cycle_changed", cycleAt: mesesDesde(ciclo, 1).toISOString() },
    });
    expect(await payments(id)).toHaveLength(1);
  });

  it("sin `expectedCycleAt` la petición ni siquiera entra: 400", async () => {
    // La acción es nueva: no hay clientes antiguos que la omitan, así que no
    // hace falta aceptar una confirmación a ciegas.
    const id = await tenant();
    const res = await call(id, { action: "confirm_debit", ticketNumber: ticketDe.get(id)! });
    expect(res.status).toBe(400);
    expect(await payments(id)).toEqual([]);
  });

  it("con el ciclo ya FUTURO y un `expectedCycleAt` viejo, la respuesta es «cambió», no «no hay nada»", async () => {
    // Antes la precondición del ciclo futuro contestaba `no_unconfirmed_debit`
    // ANTES de comparar: la pantalla recibía un 409 que no la hacía refrescar
    // y el administrador seguía viendo el ciclo viejo.
    const viejo = PERIOD_END;
    const id = await tenant({ nextChargeAt: diasDeHoy(20) });
    const res = await call(id, {
      action: "confirm_debit", ticketNumber: ticketDe.get(id)!, expectedCycleAt: viejo.toISOString(),
    });
    expect({ status: res.status, body: await res.json() }).toMatchObject({
      status: 409, body: { error: "cycle_changed", cycleAt: diasDeHoy(20).toISOString() },
    });
    expect(await payments(id)).toEqual([]);
  });

  it("la ficha mostraba «extender» y la cobertura aparece ANTES del POST: `cycle_covered`, un solo pago", async () => {
    // Reproducción 1 del revisor: la pantalla prometía extender; entre que se
    // cargó y se pulsó, otra persona anotó el mismo débito como transferencia
    // y cubrió el ciclo SIN mover `nextChargeAt`. Antes esto se tomaba como
    // «registrar aparte» y dejaba el doble de ingreso.
    const id = await tenant();
    const visto = PERIOD_END.toISOString(); // lo que vio la ficha: ciclo vencido, sin cubrir
    await db.restaurant.update({ where: { id }, data: { periodEndsAt: CUBIERTO } });
    await pagoFixture({
      restaurantId: id, amountCents: AMOUNT, method: "manual_transfer", currency: "COP",
      periodStart: PERIOD_END, periodEnd: CUBIERTO, recordedByEmail: "otra@mesapay.test",
    });
    const antes = await retrato(id);

    const res = await call(id, {
      action: "confirm_debit", ticketNumber: ticketDe.get(id)!, expectedCycleAt: visto,
    });
    expect({ status: res.status, body: await res.json() }).toMatchObject({
      status: 409, body: { error: "cycle_covered" },
    });
    // UN solo pago en total: el de la transferencia. Nada más cambió.
    expect(await retrato(id)).toEqual(antes);
    expect(await payments(id)).toHaveLength(1);
  });
});

describe("C3 · el cron no suspende a quien acaba de pagar", () => {
  it("si la confirmación entra mientras el cron manda el correo, no lo suspende", async () => {
    // Reproducción del revisor: el cron lee el período vencido, se queda en
    // el envío del correo, y entre tanto se confirma el débito. Al continuar
    // escribía `suspended = true` sobre un período ya vigente.
    const vencido = diasDeHoy(-31); // pasada la retención de #682
    const id = await tenant({ periodEndsAt: vencido, nextChargeAt: vencido });
    await db.user.create({ data: {
      restaurantId: id, email: randomUUID() + "@demo.test", passwordHash: "fixture", role: "operator",
    } });
    vi.stubEnv("CRON_SECRET", "cron-c3");

    let enElCorreo!: () => void, soltar!: () => void;
    const llego = new Promise<void>((r) => { enElCorreo = r; });
    const seguir = new Promise<void>((r) => { soltar = r; });
    m.send.mockImplementation(async () => { enElCorreo(); await seguir; return true; });
    try {
      const { POST: cron } = await import("@/app/api/cron/membership-reminders/route");
      const corriendo = (cron as (r: Request) => Promise<Response>)(
        new Request("http://localhost/api/cron/membership-reminders", {
          method: "POST", headers: { host: "localhost", "x-cron-secret": "cron-c3" },
        }),
      );
      await llego;
      // El administrador confirma el débito justo ahora.
      expect((await confirm(id)).status).toBe(200);
      const durante = await read(id);
      expect(durante.suspended).toBe(false);
      soltar();
      const resultado = await (await corriendo).json();

      const despues = await read(id);
      expect(despues.suspended).toBe(false);                       // NO lo suspende
      expect(despues.periodEndsAt).toEqual(durante.periodEndsAt);  // el período vigente queda
      expect(resultado.suspended).toBe(0);                         // y no lo cuenta
    } finally {
      soltar();
      m.send.mockResolvedValue(true);
      vi.unstubAllEnvs();
    }
  });

  it("sin carrera, el cron sigue suspendiendo igual que siempre", async () => {
    const id = await tenant({ periodEndsAt: diasDeHoy(-31), nextChargeAt: null, subscription: false });
    await db.user.create({ data: {
      restaurantId: id, email: randomUUID() + "@demo.test", passwordHash: "fixture", role: "operator",
    } });
    vi.stubEnv("CRON_SECRET", "cron-c3");
    try {
      const { POST: cron } = await import("@/app/api/cron/membership-reminders/route");
      const r = await (await (cron as (f: Request) => Promise<Response>)(
        new Request("http://localhost/api/cron/membership-reminders", {
          method: "POST", headers: { host: "localhost", "x-cron-secret": "cron-c3" },
        }),
      )).json();
      expect(r.suspended).toBeGreaterThanOrEqual(1);
      expect(await read(id)).toMatchObject({ suspended: true });
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("B3 · el webhook nunca descarta ni reescribe un cobro", () => {
  it("confirmación manual y, dos días después, un webhook con OTRO ticket: aplica y avisa", async () => {
    const id = await tenant();
    const manual = nuevoTicket();
    expect((await confirm(id, manual)).status).toBe(200);
    const real = nuevoTicket();
    const outcome = await webhook(id, real);
    expect(outcome).toMatchObject({ status: "applied", possibleDuplicateOf: manual });
    // Dos pagos: el webhook NO decide que uno sobra, sólo lo señala.
    const rows = await payments(id);
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r.providerRef).sort()).toEqual([manual, real].sort());
  });

  it("reproducción del revisor: con deriva previa, el cobro del mes nuevo se aplica y el ticket anterior queda intacto", async () => {
    const id = await tenant();
    const manual = nuevoTicket();
    expect((await confirm(id, manual)).status).toBe(200);
    // Nuestro calendario queda por delante del de Kushki (deriva heredada).
    await db.billingSubscription.update({
      where: { restaurantId: id }, data: { nextChargeAt: new Date(Date.now() + 4 * dia) },
    });
    const real = nuevoTicket();
    expect(await webhook(id, real)).toMatchObject({ status: "applied" });
    const rows = await payments(id);
    expect(rows).toHaveLength(2);
    expect(rows.find((r) => r.recordedByEmail !== "kushki-webhook")).toMatchObject({ providerRef: manual });
  });

  it("webhook normal tras un pago del webhook: sin aviso", async () => {
    const id = await tenant();
    expect(await webhook(id, ticketDe.get(id)!)).toMatchObject({ status: "applied" });
    const segundo = await webhook(id, nuevoTicket());
    expect(segundo).toMatchObject({ status: "applied" });
    expect(segundo).not.toHaveProperty("possibleDuplicateOf");
  });
});

describe("el webhook de Kushki", () => {
  it("el ciclo normal se escribe igual que antes del cambio", async () => {
    const id = await tenant();
    const outcome = await webhook(id, ticketDe.get(id)!);
    expect(outcome).toMatchObject({ status: "applied" });
    expect(await payments(id)).toEqual([expect.objectContaining({
      method: "kushki_card", kind: "recurring", providerRef: ticketDe.get(id)!,
      recordedByEmail: "kushki-webhook", amountCents: AMOUNT, currency: "COP",
    })]);
    // `base = max(periodEndsAt, now)`: con el período vencido, un mes desde hoy.
    const r = await read(id);
    expect(r.periodEndsAt!.getTime()).toBeGreaterThan(Date.now());
    expect(await sub(id)).toMatchObject({ status: "active", failedAttempts: 0, nextChargeAt: r.periodEndsAt });
  });

  it("el webhook llega DESPUÉS con el mismo ticket: no duplica ni vuelve a extender", async () => {
    const id = await tenant();
    expect((await confirm(id)).status).toBe(200);
    const after = await read(id);
    expect(await webhook(id, ticketDe.get(id)!)).toMatchObject({ status: "duplicate" });
    expect(await payments(id)).toHaveLength(1);
    expect(await read(id)).toMatchObject({ periodEndsAt: after.periodEndsAt });
  });

  it("el webhook llega ANTES: la confirmación posterior del mismo ticket no duplica", async () => {
    const id = await tenant();
    expect(await webhook(id, ticketDe.get(id)!)).toMatchObject({ status: "applied" });
    const after = await read(id);
    const res = await confirm(id);
    expect(await res.json()).toMatchObject({ ok: true, status: "duplicate" });
    expect(await payments(id)).toHaveLength(1);
    expect(await read(id)).toMatchObject({ periodEndsAt: after.periodEndsAt });
  });

  it("deriva por reintento: con el último pago del webhook y nextChargeAt 5 días adelante, un cobro nuevo SÍ se aplica", async () => {
    // Un reintento tardío deja `nextChargeAt` = día del reintento + 1 mes, así
    // que el cobro del mes siguiente llega con nuestro calendario adelantado.
    // Frenarlo dejaría al comercio cobrado y sin extender.
    const id = await tenant();
    expect(await webhook(id, ticketDe.get(id)!)).toMatchObject({ status: "applied" });
    const dentroDeCincoDias = new Date(Date.now() + 5 * 86_400_000);
    await db.billingSubscription.update({ where: { restaurantId: id }, data: { nextChargeAt: dentroDeCincoDias } });

    expect(await webhook(id, nuevoTicket())).toMatchObject({ status: "applied" });
    expect(await payments(id)).toHaveLength(2);
  });

});

describe("señales de posible duplicado: la CONSULTA, no sólo la función pura", () => {
  it("una huella huérfana sigue contando: eliminar el otro comercio no apaga el aviso", async () => {
    // B confirma T a mano; el webhook registra T en A. Los dos pagos siguen
    // contando como ingreso de la plataforma aunque B desaparezca: el pago de
    // B sobrevive con `restaurantId` nulo (`onDelete: SetNull`).
    const b = await tenant();
    const a = await tenant();
    const ticket = nuevoTicket();
    expect((await confirm(b, ticket)).status).toBe(200);
    expect(await webhook(a, ticket)).toMatchObject({ status: "applied" });
    expect((await duplicateDebitSignals(a)).sharedTickets).toEqual([ticket]);

    await eliminarComercio(b);
    // La fila de B sigue ahí, sin comercio.
    expect(await db.membershipPayment.count({ where: { providerRef: ticket, restaurantId: null } })).toBe(1);
    // Y A tiene que seguir avisado: `{ not: id }` en SQL es
    // `NOT (restaurantId = id)`, que para NULL no es cierto y perdía la fila.
    expect((await duplicateDebitSignals(a)).sharedTickets).toEqual([ticket]);
  });

  it("sin ticket repetido fuera, no inventa un aviso", async () => {
    const a = await tenant();
    expect((await confirm(a)).status).toBe(200);
    expect(await duplicateDebitSignals(a)).toMatchObject({ sharedTickets: [], pair: null });
  });

  it("`debitTicketsElsewhere` sin referencias no consulta nada", async () => {
    const a = await tenant();
    expect(await debitTicketsElsewhere(a, [])).toEqual([]);
  });
});

describe("un cuid con «ocr» dentro no tumba la petición", () => {
  it("el clasificador de secureApi trata la ruta como «cara» y pide el contexto activo", async () => {
    // `src/lib/secureApi.ts` marca como cara cualquier ruta que contenga
    // «import», «ocr» o «insights» EN CUALQUIER PARTE —incluido el id— y
    // entonces llama a `getActiveContext`, que lee cookies. Sin contexto HTTP
    // eso reventaba y la respuesta era 500: una de cada cuatro corridas
    // completas se caía porque a Prisma le tocaba un cuid con esas letras.
    const res = await call("clocrfake00000000000000", {
      action: "confirm_debit", ticketNumber: nuevoTicket(),
      expectedCycleAt: PERIOD_END.toISOString(),
    });
    expect(res.status).toBe(404); // el comercio no existe; lo que importa es que NO es 500
  });
});
