import { secureApi } from "@/lib/secureApi";
import { NextResponse } from "next/server";
import { getLocale, getTranslations } from "next-intl/server";
import { db } from "@/lib/db";
import { getErpContext, isDenied } from "@/lib/erp/access";
import { formatVoucherNumber } from "@/lib/erp/journalManual";
import { buildEntriesWhere, parseYmd } from "@/lib/erp/journalQuery";
import { parseEntrySort, sortEntryRows } from "@/lib/erp/entriesSort";
import { entrySourceLabeler } from "@/lib/erp/entrySourceLabel";
import { centsToNumber } from "@/lib/erp/ledgerCents";
import { entriesDoc } from "@/lib/erp/accountingExportDocs";
import { csvRemovedResponse, exportResponse, readExportFormat } from "@/lib/export/respond";
import { defaultLocale, isLocale } from "@/i18n/config";
import { fmtIsoDate } from "@/app/operator/reportes/_components/fmt";
import type { ModuleSlug } from "@/lib/modules";

export const dynamic = "force-dynamic";

const GATE: ModuleSlug[] = ["accounting"];

/**
 * Tope de comprobantes por archivo (un año de un comercio cabe de sobra).
 * Pasado el tope se responde 413, nunca un archivo recortado en silencio.
 */
const EXPORT_MAX_ENTRIES = 5000;

/**
 * «Comprobantes detallados» en Excel o PDF (`format=xlsx|pdf`): una fila por
 * línea de asiento, subtotal por comprobante y total, con los MISMOS filtros
 * de la lista (`desde`, `hasta`, `q`) y su orden (`sort`/`dir`; sin ellos,
 * el del libro). Incluye los anulados: siguen en el libro y su reversa los
 * netea. Sin `format` o con `format=csv` (enlaces viejos) → 410.
 */
async function GETHandler(req: Request) {
  const ctx = await getErpContext(GATE);
  if (isDenied(ctx)) {
    return NextResponse.json({ error: ctx.error }, { status: ctx.status });
  }
  const { searchParams } = new URL(req.url);
  const format = readExportFormat(searchParams);
  if (format === null || format === "csv") return csvRemovedResponse();
  const desde = searchParams.get("desde");
  const hasta = searchParams.get("hasta");
  const q = (searchParams.get("q") ?? "").trim().slice(0, 80) || null;
  if (!parseYmd(desde) || !parseYmd(hasta) || desde! > hasta!) {
    return NextResponse.json({ error: "invalid" }, { status: 400 });
  }
  const sort = parseEntrySort(searchParams);
  const [t, tErp, tRep, tx, localeValue] = await Promise.all([
    getTranslations("opComprobantes"),
    getTranslations("opErp"),
    getTranslations("opReportes"),
    getTranslations("accountingExport"),
    getLocale(),
  ]);
  const locale = isLocale(localeValue) ? localeValue : defaultLocale;
  const sourceLabel = entrySourceLabeler(
    t as unknown as Parameters<typeof entrySourceLabeler>[0],
    tErp as unknown as Parameters<typeof entrySourceLabeler>[1],
  );

  const [entries, accounts] = await Promise.all([
    db.journalEntry.findMany({
      // Los MISMOS filtros de la lista (fechas y búsqueda), sólo del comercio de la sesión.
      where: buildEntriesWhere(ctx.restaurantId, { desde, hasta, q }),
      orderBy: [
        { date: "asc" },
        { voucherNumber: { sort: "asc", nulls: "last" } },
        { createdAt: "asc" },
      ],
      take: EXPORT_MAX_ENTRIES + 1,
      include: {
        lines: {
          orderBy: { accountCode: "asc" },
          include: { costCenter: { select: { name: true } } },
        },
      },
    }),
    db.ledgerAccount.findMany({
      where: { restaurantId: ctx.restaurantId },
      select: { code: true, name: true },
    }),
  ]);
  if (entries.length > EXPORT_MAX_ENTRIES) {
    return NextResponse.json(
      { error: "too_large", format, rows: entries.length, limit: EXPORT_MAX_ENTRIES, unit: "entries" },
      { status: 413 },
    );
  }
  const nameByCode = new Map(accounts.map((a) => [a.code, a.name]));
  // Con `sort`/`dir` (los de la lista), en ese orden; sin ellos, el del libro.
  const ordered = sort
    ? sortEntryRows(
        entries.map((e) => ({ ...e, totalCents: e.lines.reduce((sum, l) => sum + centsToNumber(l.debitCents), 0) })),
        sort,
        { locale, sourceLabel },
      )
    : entries;
  const tr = t as unknown as (key: string, values?: Record<string, string | number>) => string;
  const colLabel = { date: "colDate", voucher: "colNumber", thirdParty: "colThirdParty", memo: "colMemo", source: "colSource", total: "colTotal" } as const;
  const filters = [
    ...(q ? [{ label: tx("search"), value: q }] : []),
    ...(sort
      ? [{ label: tErp("tableSortMobileLabel"), value: `${t(colLabel[sort.column])} (${tErp(sort.dir === "desc" ? "sortDirDesc" : "sortDirAsc")})` }]
      : []),
  ];
  const doc = entriesDoc(
    ordered.map((e) => ({
      date: e.date.toISOString().slice(0, 10),
      voucher: formatVoucherNumber(e.voucherNumber) || tRep("unnumbered"),
      source: sourceLabel(e.source),
      memo: e.memo ?? "",
      thirdParty: e.thirdPartyName ?? "",
      thirdPartyTaxId: e.thirdPartyTaxId ?? "",
      lines: e.lines.map((l) => ({
        accountCode: l.accountCode,
        accountName: nameByCode.get(l.accountCode) ?? "",
        costCenter: l.costCenter?.name ?? "",
        debitCents: centsToNumber(l.debitCents),
        creditCents: centsToNumber(l.creditCents),
      })),
    })),
    {
      t: tr,
      desde: desde!,
      hasta: hasta!,
      title: t("title"),
      period: tRep("periodLabel", { from: fmtIsoDate(desde!, locale), to: fmtIsoDate(hasta!, locale) }),
      filters,
      totalLabel: tx("total"),
    },
  );
  return exportResponse(doc, format, ctx);
}

export const GET = secureApi(GETHandler);
