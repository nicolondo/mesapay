import { secureApi } from "@/lib/secureApi";
import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { getLocale, getTranslations } from "next-intl/server";
import type { Locale } from "@/i18n/config";
import { getErpContext, isDenied } from "@/lib/erp/access";
import { generalLedgerDoc } from "@/lib/erp/reports/exportDocs";
import { reportPeriodText } from "@/lib/erp/reports/exportPeriod";
import { csvRemovedResponse, exportResponse, tooManyRows } from "@/lib/export/respond";
import { buildGeneralLedger } from "@/lib/erp/reports/generalLedger";
import { makeSourceLabel } from "@/lib/erp/reports/labels";
import { generalLedgerQuery, periodFromQuery, searchParamsToObject } from "@/lib/erp/reports/params";
import { periodToUtcRange } from "@/lib/erp/reports/period";
import { loadLedgerLines, loadReportAccounts } from "@/lib/erp/reports/queries";
import type { ModuleSlug } from "@/lib/modules";

export const dynamic = "force-dynamic";

const GATE: ModuleSlug[] = ["accounting"];

/**
 * Libro mayor: `?desde&hasta&cuenta[&format=xlsx|pdf]`. JSON
 * `{ period, accounts: [{ code, name, nature, initialCents, debitCents,
 * creditCents, balanceCents, movements: [...] }], totals, balanced }` o
 * el archivo (Excel o PDF): por cuenta, saldo inicial, movimientos con
 * saldo corrido y subtotal; total del período. `format=csv` → 410.
 */
async function GETHandler(req: Request) {
  const ctx = await getErpContext(GATE);
  if (isDenied(ctx)) {
    return NextResponse.json({ error: ctx.error }, { status: ctx.status });
  }
  const parsed = generalLedgerQuery.safeParse(
    searchParamsToObject(new URL(req.url).searchParams),
  );
  if (!parsed.success) {
    return NextResponse.json({ error: "invalid" }, { status: 400 });
  }
  const q = parsed.data;
  // Enlaces viejos al CSV: 410 antes de consultar nada.
  if (q.format === "csv") return csvRemovedResponse();
  const period = periodFromQuery(q);
  if (!period) {
    return NextResponse.json({ error: "invalid" }, { status: 400 });
  }
  const { from, to } = periodToUtcRange(period);
  if (q.format) {
    // Una fila por movimiento del rango (más saldos y subtotales): se cuenta
    // antes de cargar el libro.
    const moves = await db.journalLine.count({
      where: { ...(q.cuenta ? { accountCode: q.cuenta } : {}), entry: { restaurantId: ctx.restaurantId, date: { gte: from, lt: to } } },
    });
    const tooLarge = tooManyRows(moves, q.format);
    if (tooLarge) return tooLarge;
  }
  const [lines, accounts] = await Promise.all([
    loadLedgerLines(ctx.restaurantId, to, q.cuenta),
    loadReportAccounts(ctx.restaurantId),
  ]);
  const ledger = buildGeneralLedger(lines, accounts, { from, to, accountCode: q.cuenta });

  if (q.format) {
    const [t, tErp, tx, locale] = await Promise.all([
      getTranslations("opReportes"),
      getTranslations("opErp"),
      getTranslations("accountingExport"),
      getLocale(),
    ]);
    const doc = generalLedgerDoc(ledger, {
      t,
      period: reportPeriodText(t, locale as Locale, period),
      desde: period.desde,
      hasta: period.hasta,
      account: q.cuenta ?? null,
      filters: q.cuenta ? [{ label: t("glAccount"), value: q.cuenta }] : [],
      sourceLabel: makeSourceLabel(tErp),
      totalLabel: tx("total"),
    });
    return exportResponse(doc, q.format, ctx);
  }

  return NextResponse.json({
    period: { desde: period.desde, hasta: period.hasta },
    accounts: ledger.accounts,
    totals: ledger.totals,
    balanced: ledger.balanced,
  });
}

export const GET = secureApi(GETHandler);
