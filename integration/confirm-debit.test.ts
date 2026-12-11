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
import { applyRecurringCharge, confirmUnconfirmedDebit } from "@/lib/billing/subscription";
import { POST as membership } from "@/app/api/admin/membership/[id]/route";

const h = vi.hoisted(() => ({ role: "platform_admin" as Role, email: "admin@mesapay.test", audit: vi.fn() }));
vi.mock("@/auth", () => ({ auth: async () => ({ user: { id: "u1", role: h.role, email: h.email } }) }));
vi.mock("@/lib/rateLimit", () => ({ rateLimit: async () => true }));
vi.mock("@/lib/auditLog", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/auditLog")>()),
  recordAuditEvent: h.audit,
}));

const url = new URL(process.env.DATABASE_URL ?? "postgresql://localhost/invalid");
if (!["localhost", "127.0.0.1"].includes(url.hostname) || !/^\/mesapay_.*(?:test|validation)$/.test(url.pathname)) {
  throw new Error("Isolated local database required");
}

const TICKET = "821796556048481066";
// Un ticket identifica UN cobro en toda la plataforma, así que cada comercio
// de la prueba lleva el suyo (salvo donde el caso exige repetirlo a propósito).
let serie = 0;
const nuevoTicket = () => `7000000000000${String(++serie).padStart(5, "0")}`;
const ticketDe = new Map<string, string>();
const PERIOD_END = new Date("2026-12-06T00:00:00Z");
const NEXT_PERIOD_END = new Date("2027-01-06T00:00:00Z");
const AMOUNT = 150_000_000;
const tenants: string[] = [];

const call = (id: string, body: unknown) =>
  membership(
    new Request("http://localhost/api/admin/membership/" + id, {
      method: "POST", headers: { host: "localhost", "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ id }) },
  );
const confirm = (id: string, ticketNumber = ticketDe.get(id) ?? TICKET) =>
  call(id, { action: "confirm_debit", ticketNumber });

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
    lastReminderKind: "overdue", lastReminderSentAt: new Date("2026-12-08T14:00:00Z"),
  } });
  tenants.push(restaurant.id);
  ticketDe.set(restaurant.id, nuevoTicket());
  if (overrides.subscription !== false) {
    await db.billingSubscription.create({ data: {
      restaurantId: restaurant.id, amountCents: overrides.amountCents ?? AMOUNT, currency: "COP",
      status: overrides.status ?? "active", failedAttempts: overrides.failedAttempts ?? 0,
      canceledAt: overrides.canceledAt ?? null,
      kushkiSubscriptionId: overrides.kushkiSubscriptionId === undefined ? "sub_k" : overrides.kushkiSubscriptionId,
      nextChargeAt: overrides.nextChargeAt === undefined ? PERIOD_END : overrides.nextChargeAt,
      walletTrackingKey: overrides.walletTrackingKey ?? null,
      walletTrackingMode: (overrides.walletTrackingMode ?? null) as never,
      plan: "pro", cardBrand: "visa", cardLast4: "4242",
    } });
  }
  return restaurant.id;
}

const read = (id: string) => db.restaurant.findUniqueOrThrow({ where: { id } });
const sub = (id: string) => db.billingSubscription.findUniqueOrThrow({ where: { restaurantId: id } });
const payments = (id: string) => db.membershipPayment.findMany({ where: { restaurantId: id }, orderBy: { createdAt: "asc" } });
/** El webhook REAL de Kushki, por la misma puerta que usa la ruta. */
const webhook = (id: string, providerRef: string) => applyRecurringCharge({
  restaurantId: id, amountCents: AMOUNT, currency: "COP", providerRef,
  periodStart: new Date(), periodEnd: new Date("2027-02-06T00:00:00Z"),
});

beforeEach(() => { vi.clearAllMocks(); h.role = "platform_admin"; h.email = "admin@mesapay.test"; });
afterAll(async () => {
  await db.membershipPayment.deleteMany({ where: { restaurantId: { in: tenants } } });
  await db.auditEvent.deleteMany({ where: { restaurantId: { in: tenants } } });
  await db.restaurant.deleteMany({ where: { id: { in: tenants } } });
  await db.$disconnect();
});

describe("confirmar el débito automático ya cobrado", () => {
  it("registra el ticket como cobro recurrente, corre el período y apaga la alerta", async () => {
    const id = await tenant();
    ticketDe.set(id, TICKET); // el ticket real del cobro del 6 de diciembre
    const now = new Date("2026-12-11T15:00:00Z");
    expect(unconfirmedDebitAt(await sub(id), now)).toEqual(PERIOD_END);

    const res = await confirm(id);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      ok: true, status: "extended",
      periodEndsAt: NEXT_PERIOD_END.toISOString(), amountCents: AMOUNT,
    });

    expect(await payments(id)).toEqual([expect.objectContaining({
      method: "kushki_card", kind: "recurring", providerRef: TICKET, amountCents: AMOUNT,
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
      summary: expect.stringContaining(TICKET),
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
    const once = () => confirmUnconfirmedDebit({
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

  it("si un pago manual ya cubrió el ciclo, anota el ticket sin extender otra vez", async () => {
    const covered = new Date("2027-01-20T00:00:00Z");
    const id = await tenant({ periodEndsAt: covered });
    const res = await confirm(id);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, status: "already_covered", periodEndsAt: covered.toISOString() });
    expect(await read(id)).toMatchObject({ periodEndsAt: covered });
    // El ticket queda anotado y la alerta se apaga igual.
    expect(await payments(id)).toEqual([expect.objectContaining({ providerRef: ticketDe.get(id)!, periodEnd: covered })]);
    expect(await sub(id)).toMatchObject({ nextChargeAt: covered });
    expect(unconfirmedDebitAt(await sub(id), new Date("2026-12-11T15:00:00Z"))).toBeNull();
  });

  it.each([
    ["sin suscripción", { subscription: false }, "no_subscription"],
    ["sin id de Kushki", { kushkiSubscriptionId: "  " }, "no_subscription"],
    ["suscripción cancelada", { canceledAt: PERIOD_END }, "no_unconfirmed_debit"],
    ["con un cobro fallido", { failedAttempts: 1 }, "no_unconfirmed_debit"],
    ["suscripción past_due", { status: "past_due" }, "no_unconfirmed_debit"],
    ["sin cobro pendiente (fecha futura)", { nextChargeAt: new Date("2099-01-01T00:00:00Z") }, "no_unconfirmed_debit"],
    ["sin fecha de cobro", { nextChargeAt: null }, "no_unconfirmed_debit"],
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
    const dia = 86_400_000;
    const hoyUtc = Math.floor(Date.now() / dia) * dia;
    const vencido = new Date(hoyUtc - 5 * dia);
    const id = await tenant({ periodEndsAt: vencido, nextChargeAt: vencido });
    const nuevoFin = new Date(`${new Date(Date.UTC(
      vencido.getUTCFullYear(), vencido.getUTCMonth() + 1, vencido.getUTCDate(),
    )).toISOString().slice(0, 10)}T00:00:00.000Z`);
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
  it("1 · ticket equivocado y webhook con el correcto: UN pago, conciliado y auditado", async () => {
    const id = await tenant();
    const equivocado = nuevoTicket(), real = nuevoTicket();
    expect((await confirm(id, equivocado)).status).toBe(200);
    expect(await read(id)).toMatchObject({ periodEndsAt: NEXT_PERIOD_END });

    const outcome = await webhook(id, real);
    expect(outcome).toMatchObject({ status: "reconciled", previousRef: equivocado });
    // Ni un segundo pago ni un segundo mes: la referencia se corrige.
    const rows = await payments(id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ providerRef: real, amountCents: AMOUNT });
    expect(await read(id)).toMatchObject({ periodEndsAt: NEXT_PERIOD_END });
    expect(await sub(id)).toMatchObject({ nextChargeAt: NEXT_PERIOD_END });
  });

  it("1b · dos administradores con tickets distintos en paralelo: uno extiende y el otro queda sin ciclo", async () => {
    const id = await tenant();
    const [a, b] = await Promise.all([
      confirmUnconfirmedDebit({ restaurantId: id, providerRef: nuevoTicket(), recordedByEmail: "a@mesapay.test" }),
      confirmUnconfirmedDebit({ restaurantId: id, providerRef: nuevoTicket(), recordedByEmail: "b@mesapay.test" }),
    ]);
    expect([a.status, b.status].sort()).toEqual(["extended", "no_unconfirmed_debit"]);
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

  it("2 · cobro a las 12:00 UTC: extiende, nunca «already_covered» sin pago previo", async () => {
    const mediodia = new Date("2026-12-06T12:00:00Z");
    const id = await tenant({ periodEndsAt: mediodia, nextChargeAt: mediodia });
    const res = await confirm(id);
    expect(await res.json()).toMatchObject({ ok: true, status: "extended" });
    // El ciclo se decide entre dos fechas de la base, no con una digitada. El
    // mes se suma con `addMonthsIso` (la misma aritmética del webhook), que
    // trabaja en días: el período nuevo cierra a medianoche UTC.
    expect(await read(id)).toMatchObject({ periodEndsAt: new Date("2027-01-06T00:00:00Z") });
    expect(await payments(id)).toHaveLength(1);
    expect(unconfirmedDebitAt(await sub(id), new Date("2026-12-11T15:00:00Z"))).toBeNull();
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
    const pending = confirmUnconfirmedDebit({ restaurantId: id, providerRef: ticketDe.get(id)!, recordedByEmail: "a@mesapay.test" });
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

  it("un ciclo ya saldado por el propio webhook no se cobra dos veces", async () => {
    const id = await tenant();
    expect(await webhook(id, ticketDe.get(id)!)).toMatchObject({ status: "applied" });
    // Otro evento con un ticket nuevo sobre el ciclo ya saldado.
    expect(await webhook(id, nuevoTicket())).toMatchObject({ status: "already_settled" });
    expect(await payments(id)).toHaveLength(1);
  });
});
