"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { checkOptionalInvoiceEmail } from "@/lib/simpleInvoiceRequest";
import { StaffPrintButton } from "@/components/print/StaffPrintButton";
import {
  invoicePrintHref,
  type StaffPrintAccess,
} from "@/lib/print/staffPrint";
import { scrollDialogStickyHeaderPaperSpaceY } from "@/components/ui/scrollDialogStickyHeader";

/**
 * "Factura genérica" (tirilla a consumidor final): a lo sumo un correo, sin
 * datos del comensal. Flujo independiente del formal (`InvoiceFormSheet`).
 *
 * Dos momentos, un mismo sheet, y en los dos el correo es OPCIONAL (el
 * dueño: "si no se pone ningún correo en lo de la factura electrónica
 * genérica que igual se genere la factura para poderla imprimir"):
 *  - `beforePayment` (checkout): la orden todavía no está paga. El backend
 *    guarda la intención —con o sin correo— y responde `deferred: true`; la
 *    factura se emite al confirmarse el cobro y queda lista para imprimir
 *    (sola, si el local tiene impresora de facturas; si no, desde la
 *    pantalla de "listo"). Con correo, además se envía.
 *  - después de pagar (/done): la factura se emite en el momento para
 *    imprimir o descargar, y se envía si dejaron correo.
 *
 * Las claves i18n viven en el namespace `done` — nació ahí y renombrarlas
 * costaría tocar los tres catálogos sin ganar nada.
 */
export function SimpleInvoiceSheet({
  tenantSlug,
  orderId,
  prefillEmail = null,
  beforePayment = false,
  operatorMode = false,
  staffPrint = null,
  closeOnSave = false,
  onClose,
  onSaved,
}: {
  tenantSlug: string;
  orderId: string;
  /**
   * Cerrar apenas se guarda, sin la pantalla de "listo". Lo usa la factura
   * ANTES de cobrar (`PreInvoiceAction`): ahí el correo es un dato más de la
   * factura que se va a emitir, no una solicitud que "llega al pagar".
   */
  closeOnSave?: boolean;
  /**
   * Quien mira es STAFF (verificado por el server): "Imprimir factura" sale
   * por el agente, como las comandas. null (el comensal): abre la vista.
   */
  staffPrint?: StaffPrintAccess | null;
  /** Correo que el comensal ya tipeó al pagar con tarjeta, si lo tenemos. */
  prefillEmail?: string | null;
  /** La orden todavía no está paga (se está pidiendo desde el checkout). */
  beforePayment?: boolean;
  /** El mesero cobra por el cliente: la copia va en tercera persona. */
  operatorMode?: boolean;
  onClose: () => void;
  /**
   * Se dispara con el correo guardado (null = sin correo, sólo para
   * imprimir), para que el caller pinte el resumen.
   */
  onSaved?: (email: string | null) => void;
}) {
  const t = useTranslations("done");
  // Prellenado con el correo que el diner tipeó al pagar con tarjeta: así no
  // vuelve a escribirlo, sólo confirma y genera.
  const [email, setEmail] = useState(prefillEmail ?? "");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [done, setDone] = useState<
    | { deferred: true; email: string | null }
    | { deferred: false; invoiceUrl: string; email: string | null }
    | null
  >(null);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    // El correo es OPCIONAL antes y después del pago: sin él la factura
    // igual se genera para imprimir/descargar. Sólo se valida si escribió
    // algo (misma regla en todos los puntos de entrada).
    const checked = checkOptionalInvoiceEmail(email);
    if (!checked.ok) {
      setErr(t("invErrEmail"));
      return;
    }
    const mail = checked.email;
    setBusy(true);
    setErr(null);
    const r = await fetch(
      `/api/tenant/${tenantSlug}/orders/${orderId}/simple-invoice`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: mail ?? "" }),
      },
    );
    setBusy(false);
    if (!r.ok) {
      const j = (await r.json().catch(() => ({}))) as { error?: string };
      setErr(simpleInvoiceError(j.error, t));
      return;
    }
    const j = (await r.json()) as { invoiceUrl?: string; deferred?: boolean };
    if (closeOnSave) {
      onSaved?.(mail);
      onClose();
      return;
    }
    if (j.deferred) {
      setDone({ deferred: true, email: mail });
    } else {
      setDone({ deferred: false, invoiceUrl: j.invoiceUrl ?? "", email: mail });
    }
    onSaved?.(mail);
  }

  return (
    <div
      className="fixed inset-0 z-50 bg-ink/40 flex items-end md:items-center justify-center p-0 md:p-6"
      // El staff (`operatorMode`) digita el correo por el cliente: ahí tocar
      // afuera NO cierra mientras es formulario (un clic perdido lo borraba).
      // El resultado, y todo para el comensal, sigue cerrando como siempre.
      onClick={operatorMode && !done ? undefined : onClose}
    >
      <div
        className="flex flex-col overflow-hidden w-full md:max-w-md bg-paper rounded-t-3xl md:rounded-3xl border border-hairline max-h-[90dvh]"
        onClick={(e) => e.stopPropagation()}
      >
        <div className={scrollDialogStickyHeaderPaperSpaceY}>
          <div>
            <div className="font-mono text-[10px] tracking-[0.15em] uppercase text-muted">
              {t("invSimpleLabel")}
            </div>
            <h2 className="font-display text-2xl mt-1">
              {!done
                ? t("invYourReceipt")
                : done.deferred
                  ? done.email
                    ? t("invDeferredTitle")
                    : t("invDeferredPrintTitle")
                  : done.email
                    ? t("invSentTitle")
                    : t("invGeneratedReady")}
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="text-muted text-sm shrink-0 -my-3 -mr-3 inline-flex min-h-[44px] min-w-[44px] items-center justify-center"
            aria-label={t("close")}
          >
            {"✕"}
          </button>
        </div>
        <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain pt-4 px-5 pb-5 space-y-4">

        {done ? (
          <>
            <p className="text-sm text-ink/80">
              {done.deferred ? (
                done.email ? (
                  t.rich(
                    operatorMode ? "invDeferredBodyOp" : "invDeferredBody",
                    {
                      email: done.email,
                      b: (chunks) => <strong>{chunks}</strong>,
                    },
                  )
                ) : (
                  // Sin correo: no se envía nada, pero la factura se genera
                  // al confirmarse el cobro y queda lista para imprimir.
                  <span>
                    {t(
                      operatorMode
                        ? "invDeferredPrintBodyOp"
                        : "invDeferredPrintBody",
                    )}
                  </span>
                )
              ) : done.email ? (
                t.rich("invSentBody", {
                  email: done.email,
                  b: (chunks) => <strong>{chunks}</strong>,
                })
              ) : (
                <span>{t("invGeneratedReadyBody")}</span>
              )}
            </p>
            {!done.deferred && done.invoiceUrl && staffPrint && (
              <div className="space-y-1">
                <StaffPrintButton
                  destinationVariant="pay"
                  doc={{
                    kind: "invoice",
                    orderId,
                    href: invoicePrintHref({ invoiceUrl: done.invoiceUrl }),
                  }}
                  label={t("invPrintInvoice")}
                  canConfigurePrinters={staffPrint.canConfigurePrinters}
                  className="block text-center w-full h-12 rounded-2xl bg-ink text-bone text-sm font-medium disabled:opacity-60"
                  statusClassName="block text-xs leading-snug"
                />
              </div>
            )}
            {/* El comensal: abre la vista para imprimirla en SU equipo.
                Nunca encola en el local (ver `staffPrint.ts`). */}
            {!done.deferred && done.invoiceUrl && !staffPrint && (
              <a
                href={`${done.invoiceUrl}?print=1`}
                target="_blank"
                rel="noreferrer"
                className="block text-center w-full h-12 leading-[3rem] rounded-2xl bg-ink text-bone text-sm font-medium"
              >
                {t("invPrintInvoice")}
              </a>
            )}
            <button
              type="button"
              onClick={onClose}
              className="w-full h-10 rounded-2xl border border-hairline text-sm"
            >
              {t("close")}
            </button>
          </>
        ) : (
          <form onSubmit={submit} className="space-y-3">
            <p className="text-sm text-muted">
              {beforePayment
                ? t(
                    operatorMode
                      ? "invSimpleIntroBeforeOp"
                      : "invSimpleIntroBefore",
                  )
                : t("invSimpleIntro")}
            </p>
            <label className="block">
              <div className="font-mono text-[10px] tracking-[0.14em] uppercase text-muted mb-1">
                {t("invEmailFieldOptional")}
              </div>
              <input
                type="email"
                inputMode="email"
                autoComplete="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder={t("invEmailPlaceholder")}
                className="w-full h-11 px-3 rounded-lg border border-hairline bg-paper text-sm"
              />
            </label>
            {err && <div className="text-xs text-danger">{err}</div>}
            <button
              type="submit"
              disabled={busy}
              className="w-full h-12 rounded-2xl bg-ink text-bone text-base font-medium disabled:opacity-50"
            >
              {busy
                ? beforePayment
                  ? t("invSaving")
                  : t("invGenerating")
                : beforePayment
                  ? t("invRequestInvoice")
                  : t("invGenerateInvoice")}
            </button>
          </form>
        )}
        </div>
      </div>
    </div>
  );
}

function simpleInvoiceError(
  code: string | undefined,
  t: ReturnType<typeof useTranslations>,
): string {
  switch (code) {
    case "invalid_email":
      return t("invErrEmail");
    case "not_found":
      return t("invErrNotFound");
    default:
      return t("invErrGenerate");
  }
}
