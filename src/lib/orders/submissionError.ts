/** Mensajes de la carta: un rechazo HTTP no significa que se perdió la conexión. */
export function orderSubmissionErrorKey(status: number, error: unknown, isStaff: boolean) {
  if (status === 401) return "sendSessionExpired" as const;
  if (status === 403) return "sendAccessDenied" as const;
  if (status === 429) return "sendRateLimited" as const;
  if (status >= 500) return "sendUnconfirmed" as const;
  switch (error) {
    case "order_invoiced":
      return isStaff ? "orderInvoicedStaff" as const : "orderInvoicedDiner" as const;
    case "order_closed":
      return "sendOrderClosed" as const;
    case "order_amount_limit_exceeded":
      return "sendAmountLimit" as const;
    case "invalid items":
      return "sendItemsUnavailable" as const;
    case "invalid table":
    case "unknown tenant":
      return "sendInvalidTable" as const;
    default:
      return "sendRejected" as const;
  }
}
