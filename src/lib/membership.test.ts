import { describe, it, expect } from "vitest";
import {
  WEBHOOK_ACTOR,
  debitLinkEligible,
  deriveMembershipStatus,
  possibleDuplicateDebit,
  shouldHoldForUnconfirmedDebit,
  unconfirmedDebitAt,
} from "./membership";

const now = new Date("2026-12-01T12:00:00Z");
const day = 86400000;

describe.each([-1, 0, 1, 3, 5, 6, 7])("membership with %i days until expiry", days => {
  const periodEndsAt = new Date(+now + days * day);
  const input = { plan: "pro" as const, suspended: false, periodEndsAt, now };
  const healthy = { status: "active", kushkiSubscriptionId: "sub", failedAttempts: 0, canceledAt: null, nextChargeAt: periodEndsAt };
  const cases = [
    ["on time", healthy, true],
    ["before expiry", { ...healthy, nextChargeAt: new Date(+periodEndsAt - 3600000) }, true],
    ["missing provider id", { ...healthy, kushkiSubscriptionId: null }, false],
    ["missing subscription", null, false],
    ["past due", { ...healthy, status: "past_due" }, false],
    ["canceled", { ...healthy, status: "canceled" }, false],
    ["cancel timestamp", { ...healthy, canceledAt: now }, false],
    ["failed attempt", { ...healthy, failedAttempts: 1 }, false],
    ["no charge date", { ...healthy, nextChargeAt: null }, false],
    ["late charge", { ...healthy, nextChargeAt: new Date(+periodEndsAt + 1) }, false],
    ["stale charge", { ...healthy, nextChargeAt: new Date(+now - 2 * day - 1) }, false],
  ] as const;
  it.each(cases)("%s", (_label, billingSubscription, covered) => {
    const expected = covered ? "al_dia" : days < 0 ? "vencido" : days <= 5 ? "por_vencer" : "al_dia";
    expect(deriveMembershipStatus({ ...input, billingSubscription })).toBe(expected);
  });
});

describe("Son & Melona’s renewal at midnight UTC on 6 December", () => {
  const periodEndsAt = new Date("2026-12-06T00:00:00Z");
  const subscription = { status: "active", kushkiSubscriptionId: "sub", canceledAt: null, failedAttempts: 0, nextChargeAt: periodEndsAt };
  const tenant = { plan: "pro" as const, suspended: false, periodEndsAt, billingSubscription: subscription };
  it.each([
    ["2026-12-06T10:30:00Z", "al_dia"], ["2026-12-06T23:59:00Z", "al_dia"],
    ["2026-12-07T23:00:00Z", "al_dia"], ["2026-12-08T00:00:00Z", "al_dia"],
    ["2026-12-08T00:00:00.001Z", "vencido"], ["2026-12-08T01:00:00Z", "vencido"],
  ])("at %s the operator sees %s and the admin sees the expected charge", (timestamp, status) => {
    const now = new Date(timestamp);
    expect(deriveMembershipStatus({ ...tenant, now })).toBe(status);
    expect(unconfirmedDebitAt(subscription, now)).toEqual(periodEndsAt);
    expect(deriveMembershipStatus({ ...tenant, now, suspended: true })).toBe("suspendido");
  });
  it("clears the admin alert when a webhook records payment or failure", () => {
    const now = new Date("2026-12-06T10:30:00Z");
    expect(unconfirmedDebitAt({ ...subscription, nextChargeAt: new Date("2027-01-06") }, now)).toBeNull();
    expect(unconfirmedDebitAt({ ...subscription, status: "past_due" }, now)).toBeNull();
  });
});

describe("protection for a healthy debit without confirmation", () => {
  const end = new Date("2026-12-06T05:00:00-05:00");
  const healthy = { status: "active", kushkiSubscriptionId: "sub", failedAttempts: 0, canceledAt: null, nextChargeAt: end };

  it.each([
    [day, true], [6 * day, true], [7 * day, true], [8 * day, true], [29 * day, true],
    [30 * day - 1, true], [30 * day, false], [31 * day, false],
  ] as const)("at expiry + %i ms, protects=%s and keeps the admin alert", (elapsed, protects) => {
    const now = new Date(+end + elapsed);
    expect(unconfirmedDebitAt(healthy, now)).toEqual(end);
    expect(shouldHoldForUnconfirmedDebit(healthy, end, now)).toBe(protects);
  });

  it.each([
    ["one millisecond before the window", -2 * day - 1, false],
    ["start of the window", -2 * day, true],
    ["end of the window", 0, true],
    ["after expiry", 1, false],
  ] as const)("matches the debit to this period: %s", (_case, offset, holds) => {
    const nextChargeAt = new Date(+end + offset);
    const debit = { ...healthy, nextChargeAt };
    const now = new Date(+end + 7 * day);
    expect(unconfirmedDebitAt(debit, now)).toEqual(nextChargeAt);
    expect(shouldHoldForUnconfirmedDebit(debit, end, now)).toBe(holds);
  });

  it("does not hold before expiry even when the debit is already unconfirmed", () => {
    const now = new Date(+end - 1);
    const debit = { ...healthy, nextChargeAt: new Date(+end - day) };
    expect(unconfirmedDebitAt(debit, now)).toEqual(debit.nextChargeAt);
    expect(shouldHoldForUnconfirmedDebit(debit, end, now)).toBe(false);
  });

  it("measures the 30 days from the paid period end even when the scheduled debit was earlier", () => {
    const debit = { ...healthy, nextChargeAt: new Date(+end - 2 * day) };
    expect(shouldHoldForUnconfirmedDebit(debit, end, new Date(+end + 29 * day))).toBe(true);
    expect(shouldHoldForUnconfirmedDebit(debit, end, new Date(+end + 30 * day))).toBe(false);
  });

  it.each([
    ["absent subscription", null],
    ["failed attempt", { ...healthy, failedAttempts: 1 }],
    ["canceled", { ...healthy, canceledAt: end }],
    ["inactive", { ...healthy, status: "past_due" }],
    ["missing provider id", { ...healthy, kushkiSubscriptionId: "   " }],
    ["missing charge date", { ...healthy, nextChargeAt: null }],
    ["renewed", { ...healthy, nextChargeAt: new Date(+end + 31 * day) }],
  ] as const)("does not protect when %s", (_label, subscription) => {
    const now = new Date(+end + 7 * day);
    expect(unconfirmedDebitAt(subscription, now)).toBeNull();
    expect(shouldHoldForUnconfirmedDebit(subscription, end, now)).toBe(false);
  });
});

describe("possibleDuplicateDebit", () => {
  const base = { method: "kushki_card", kind: "recurring" };
  const confirmado = (ref: string, at: Date) => ({ ...base, providerRef: ref, recordedByEmail: "admin@mesapay.co", createdAt: at });
  const automatico = (ref: string, at: Date) => ({ ...base, providerRef: ref, recordedByEmail: WEBHOOK_ACTOR, createdAt: at });

  it("señala el par cuando una persona y el webhook anotan tickets distintos en el mismo ciclo", () => {
    expect(possibleDuplicateDebit([
      confirmado("111", new Date("2026-12-06T10:00:00Z")),
      automatico("222", new Date("2026-12-09T22:00:00Z")),
    ])).toEqual({ confirmedRef: "111", webhookRef: "222", daysApart: 3 });
  });

  it("vale en los dos órdenes: el webhook puede llegar antes que la confirmación", () => {
    expect(possibleDuplicateDebit([
      automatico("222", new Date("2026-12-06T10:00:00Z")),
      confirmado("111", new Date("2026-12-09T10:00:00Z")),
    ])).toEqual({ confirmedRef: "111", webhookRef: "222", daysApart: 3 });
  });

  it("no señala nada cuando los dos apuntes son del mismo ticket", () => {
    const at = new Date("2026-12-06T10:00:00Z");
    expect(possibleDuplicateDebit([confirmado("111", at), automatico("111", new Date(+at + day))])).toBeNull();
  });

  it("no señala dos mensualidades consecutivas (>= 25 días)", () => {
    expect(possibleDuplicateDebit([
      confirmado("111", new Date("2026-12-06T10:00:00Z")),
      automatico("222", new Date("2026-12-31T10:00:00Z")),
    ])).toBeNull();
  });

  it("24 días sí, 25 no — el borde exacto de la ventana", () => {
    const uno = new Date("2026-12-06T10:00:00Z");
    const par = (dias: number) => possibleDuplicateDebit([confirmado("111", uno), automatico("222", new Date(+uno + dias * day))]);
    expect(par(24)).toMatchObject({ daysApart: 24 });
    expect(par(25)).toBeNull();
  });

  it("ignora lo que no es un cobro recurrente de tarjeta", () => {
    const at = new Date("2026-12-06T10:00:00Z");
    expect(possibleDuplicateDebit([
      confirmado("111", at),
      { ...automatico("222", at), kind: "initial" },
      { ...automatico("333", at), method: "manual_transfer" },
      { ...automatico("444", at), providerRef: null },
    ])).toBeNull();
  });

  it("dos confirmaciones manuales no son sospecha: el aviso es para el cruce con el webhook", () => {
    const at = new Date("2026-12-06T10:00:00Z");
    expect(possibleDuplicateDebit([confirmado("111", at), confirmado("222", new Date(+at + day))])).toBeNull();
    expect(possibleDuplicateDebit([automatico("111", at), automatico("222", new Date(+at + day))])).toBeNull();
  });

  it("con varios pares devuelve el más reciente", () => {
    expect(possibleDuplicateDebit([
      confirmado("111", new Date("2026-10-06T10:00:00Z")),
      automatico("222", new Date("2026-10-08T10:00:00Z")),
      confirmado("333", new Date("2026-12-06T10:00:00Z")),
      automatico("444", new Date("2026-12-07T10:00:00Z")),
    ])).toMatchObject({ confirmedRef: "333", webhookRef: "444" });
  });

  it("sin pagos no hay sospecha", () => {
    expect(possibleDuplicateDebit([])).toBeNull();
  });
});

describe("debitLinkEligible", () => {
  const cycleAt = new Date("2026-12-06T00:00:00Z");
  const ctx = { covered: true, cycleAt, subscriptionAmountCents: 150_000_000 };
  const manual = {
    method: "manual_transfer", providerRef: null, createdAt: cycleAt,
    amountCents: 150_000_000, hasCommission: false,
  };

  it("acepta la fila manual sin ticket de la ventana del cobro", () => {
    expect(debitLinkEligible(manual, ctx)).toBe(true);
  });

  it("sólo en modo cubierto: con el ciclo sin cubrir, vincular no crearía el mes nuevo", () => {
    expect(debitLinkEligible(manual, { ...ctx, covered: false })).toBe(false);
  });

  it.each([
    ["de tarjeta", { method: "kushki_card" }],
    ["con ticket", { providerRef: "821796556048481066" }],
  ])("rechaza una fila %s", (_label, cambio) => {
    expect(debitLinkEligible({ ...manual, ...cambio }, ctx)).toBe(false);
  });

  it("la ventana son 48 h ANTES del cobro, ni una hora más", () => {
    const en = (h: number) => debitLinkEligible({ ...manual, createdAt: new Date(+cycleAt - h * 3600_000) }, ctx);
    expect(en(48)).toBe(true);
    expect(en(49)).toBe(false);
    // Después del cobro no hay tope: el pago se anota cuando alguien lo ve.
    expect(debitLinkEligible({ ...manual, createdAt: new Date(+cycleAt + 30 * day) }, ctx)).toBe(true);
  });

  it("con comisión calculada sobre OTRO importe, no: vincular reescribe el importe", () => {
    expect(debitLinkEligible({ ...manual, amountCents: 1, hasCommission: true }, ctx)).toBe(false);
  });

  it("con comisión y el MISMO importe, sí: la base no cambia", () => {
    expect(debitLinkEligible({ ...manual, hasCommission: true }, ctx)).toBe(true);
  });

  it("sin comisión, el importe da igual (una cortesía de $0 se puede vincular)", () => {
    expect(debitLinkEligible({ ...manual, amountCents: 0 }, ctx)).toBe(true);
  });
});
