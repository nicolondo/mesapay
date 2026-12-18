import { describe, expect, it } from "vitest";
import { orderSubmissionErrorKey } from "./submissionError";

describe("motivo visible cuando no se confirma un pedido", () => {
  it.each([
    [400, "invalid payload", "sendRejected"],
    [400, "invalid items", "sendItemsUnavailable"],
    [400, "invalid table", "sendInvalidTable"],
    [400, "order_amount_limit_exceeded", "sendAmountLimit"],
    [409, "order_closed", "sendOrderClosed"],
    [401, undefined, "sendSessionExpired"],
    [403, "forbidden", "sendAccessDenied"],
    [429, "rate_limit", "sendRateLimited"],
    [500, "internal_error", "sendUnconfirmed"],
    [502, undefined, "sendUnconfirmed"],
  ] as const)("HTTP %s / %s tiene un mensaje propio", (status, error, expected) => {
    expect(orderSubmissionErrorKey(status, error, true)).toBe(expected);
  });

  it("conserva las indicaciones según el rol para una cuenta ya facturada", () => {
    expect(orderSubmissionErrorKey(409, "order_invoiced", true)).toBe("orderInvoicedStaff");
    expect(orderSubmissionErrorKey(409, "order_invoiced", false)).toBe("orderInvoicedDiner");
  });
});
