import { createElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { it, expect, vi } from "vitest";
import { SubscriptionClient } from "./SubscriptionClient";

vi.mock("next/navigation", () => ({ useRouter: () => ({}) }));
vi.mock("next-intl", () => ({ useLocale: () => "es", useTranslations: () => (key: string) => key }));

const active = { status: "active", cardBrand: null, cardLast4: null, cardExpMonth: null, cardExpYear: null, nextChargeAtIso: null };
function render(subscription: ComponentProps<typeof SubscriptionClient>["subscription"]) {
  return renderToStaticMarkup(createElement(SubscriptionClient, {
    plan: "pro", monthlyPriceCents: 10000, periodEndsAtIso: null, statusKey: "active",
    currency: "COP", subscription, payments: [], kushkiPublicKey: null, kushkiMode: "mock",
  }));
}
it("labels active automatic debit with or without stored card details", () => {
  expect(render(active)).toContain("autoDebitActive");
  expect(render(active)).not.toContain("noAutoDebit");
  const html = render({ ...active, cardBrand: "visa", cardLast4: "0012" });
  expect(html).toContain("Visa");
  expect(html).toContain("0012");
});
it("offers a card change for a failed debit without offering activation", () => {
  const html = render({ ...active, status: "past_due" });
  expect(html).toContain("autoDebitFailed");
  expect(html).toContain("changeCardBtn");
  expect(html).not.toContain("activateBtn");
  expect(html).not.toContain("noAutoDebit");
});
it("labels absent and canceled subscriptions as having no automatic debit", () => {
  expect(render(null)).toContain("noAutoDebit");
  expect(render({ ...active, status: "canceled" })).toContain("noAutoDebit");
});
