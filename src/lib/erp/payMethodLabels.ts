// Rótulo (clave de `opErp`) de cada medio de pago en los libros contables:
// lo comparten la pantalla del libro de ventas y su exportación.
export const PAY_METHOD_KEYS: Record<string, string> = {
  // Efectivo: el histórico (demo_cash) y el actual (cash) se rotulan igual.
  demo_cash: "mCash",
  cash: "mCash",
  demo_card: "mDemoCard",
  wompi_card: "mWompiCard",
  wompi_pse: "mWompiPse",
  wompi_nequi: "mWompiNequi",
  kushki_apple_pay: "mKushkiApplePay",
  kushki_google_pay: "mKushkiGooglePay",
  kushki_card_terminal: "mKushkiCardTerminal",
  kushki_card: "mKushkiCard",
  kushki_pse: "mKushkiPse",
  kushki_bre_b: "mKushkiBreB",
  external_terminal: "mExternalTerminal",
  reservation_deposit: "mReservationDeposit",
  voucher: "mVoucher",
  customer_credit: "mCustomerCredit",
};

/** Rótulo traducido del medio (el código si no tiene). */
export function payMethodLabel(method: string, t: (key: string) => string): string {
  const key = PAY_METHOD_KEYS[method];
  return key ? t(key) : method;
}
