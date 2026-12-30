/** Retenciones practicadas. El asiento diario no guarda los IDs de sus
 * documentos. Sólo se abre un grupo si se puede explicar TODO su movimiento
 * por origen, día del motor, cuenta e impuesto, hasta el último centavo. */
import { matchesPurchaseRetentions, retentionAmountForRate } from "../purchaseRetentions";
import { ENGINE } from "../engineCodes";
import { docHref } from "./auxRows";
import { purchaseLineTaxCents, type ExpenseTaxInput, type PurchaseTaxInput } from "./taxesDocuments";
import type { LedgerFact } from "./taxesDrill";
import { engineDay } from "./taxesReconcile";

export const practicedKinds = ["retefuente", "reteiva", "reteica"] as const;
export type PracticedKind = (typeof practicedKinds)[number];
export const isPracticed = (k: string): k is PracticedKind => practicedKinds.some((v) => v === k);
const accounts = { retefuente: ENGINE.RETEFUENTE, reteiva: ENGINE.RETEIVA, reteica: ENGINE.RETEICA };

export type PracticedRow = {
  key: string;
  family: PracticedKind;
  dateIso: string;
  source: string;
  accountCode: string;
  accountName: string;
  party: string | null;
  nit: string | null;
  document: string | null;
  internal: boolean;
  href: string | null;
  conceptName: string | null;
  baseCents: number | null;
  /** Fracción (0.025 = 2.5 %), sin redondear para Excel. */
  rate: number | null;
  calculated: boolean;
  valorCents: number;
  entryId: string | null;
  voucher: string | null;
  voided: boolean;
  reversal: boolean;
  mismatch: boolean;
  headerMismatch?: boolean;
  adjusted?: boolean;
};

export type PracticedSection = {
  family: PracticedKind;
  /** Sólo compras y gastos, incluidas sus reversas. */
  rows: PracticedRow[];
  /** Pagos de declaraciones, manuales y demás movimientos de la cuenta. */
  movements: PracticedRow[];
  /** Sólo referencia. No se vuelve a sumar lo que está en las líneas sin identificar. */
  pending: PracticedRow[];
  bookCents: number;
  docCents: number;
};

export type PracticedReport = Record<PracticedKind, PracticedSection>;
export type RetentionDocuments = { purchases: readonly PurchaseTaxInput[]; expenses: readonly ExpenseTaxInput[] };

function amount(doc: ExpenseTaxInput | PurchaseTaxInput, kind: PracticedKind) {
  return kind === "retefuente" ? doc.retefuenteCents : kind === "reteiva" ? doc.reteIvaCents : doc.reteIcaCents;
}

const groupKey = (source: string, day: string, code: string, kind: string) => [source, day, code, kind].join("|");
function append<T>(groups: Map<string, T[]>, key: string, item: T) {
  const group = groups.get(key);
  if (group) group.push(item);
  else groups.set(key, [item]);
}

function documentGroups({ purchases, expenses }: RetentionDocuments, cutoff: number, postable: (code: string) => string) {
  const groups = new Map<string, PracticedRow[]>();
  function add(doc: ExpenseTaxInput | PurchaseTaxInput, family: PracticedKind, valorCents: number,
    base: number, saved?: NonNullable<ExpenseTaxInput["retentions"] | PurchaseTaxInput["retentions"]>[number], index = 0, headerMismatch = false) {
    if (!valorCents) return;
    const expense = "expenseId" in doc;
    const source = expense ? "expense" : "purchase";
    const id = expense ? doc.expenseId : doc.purchaseId;
    const day = engineDay(expense ? "gastos" : "compras", doc.dateIso, cutoff)!;
    // En compras el asiento usa la cuenta del motor por familia, siempre.
    const accountCode = postable((expense && saved && "accountCode" in saved && saved.accountCode) || accounts[family]);
    const baseCents = base > 0 || (expense && saved) ? base : null;
    const tariff = saved?.rateBps;
    append(groups, groupKey(source, day, accountCode, family), {
      key: [source, id, family, saved?.id ?? index].join(":"),
      family, dateIso: day, source, accountCode, accountName: "",
      party: doc.supplierName, nit: doc.supplierTaxId,
      document: expense ? doc.supplierDocument || doc.internalNumber || null : doc.document,
      internal: expense ? !doc.supplierDocument && !!doc.internalNumber : !!doc.internalNumber,
      href: expense ? doc.href : docHref("purchase", id),
      conceptName: saved?.name ?? null,
      baseCents, rate: tariff != null ? tariff / 10_000 : baseCents ? valorCents / baseCents : null,
      calculated: tariff == null && baseCents !== null, valorCents,
      ...(!expense && tariff != null && retentionAmountForRate(tariff, base) !== valorCents && { adjusted: true }),
      entryId: null, voucher: null, voided: false, reversal: false, mismatch: false, headerMismatch,
    });
  }

  for (const p of purchases) {
    // Una OC recibida, incluso por partes: la cabecera YA incluye lo
    // retenido al recibir. No sumar receptionRetentionCents otra vez.
    if (p.retentions?.length && matchesPurchaseRetentions(p, p.retentions)) {
      for (const r of p.retentions) {
        if (isPracticed(r.kind)) add(p, r.kind, r.amountCents, r.baseCents, r);
      }
      continue;
    }
    const net = p.lines.reduce((sum, l) => sum + l.netCents, 0);
    const iva = p.lines.reduce((sum, l) => sum + (l.taxCents ?? purchaseLineTaxCents(l.netCents, l.taxPct)), 0);
    for (const k of practicedKinds) add(p, k, amount(p, k), k === "reteiva" ? iva : net);
  }
  for (const e of expenses) {
    for (const k of practicedKinds) {
      const saved = e.retentions?.filter((r) => r.kind === k && r.amountCents) ?? [];
      const mismatch = saved.reduce((s, r) => s + r.amountCents, 0) !== amount(e, k);
      saved.forEach((r, i) => add(e, k, r.amountCents, r.baseCents, r, i, mismatch));
      // Gasto histórico con sólo la cabecera. Si hay foto, jamás crear
      // una "retención" por la diferencia entre ésta y la cabecera.
      if (!saved.length) add(e, k, amount(e, k), k === "reteiva" ? e.ivaCents : e.baseCents);
    }
  }
  return groups;
}

export function buildPracticedReport(
  docs: RetentionDocuments, ledger: readonly LedgerFact[], cutoff: number,
  historical: RetentionDocuments = { purchases: [], expenses: [] },
  postable: (code: string) => string = (code) => code,
): PracticedReport {
  const sectionFor = (family: PracticedKind): PracticedSection => ({
    family, rows: [], movements: [], pending: [], bookCents: 0,
    docCents: [...docs.purchases, ...docs.expenses].reduce((s, d) => s + amount(d, family), 0),
  });
  const sections: PracticedReport = {
    retefuente: sectionFor("retefuente"), reteiva: sectionFor("reteiva"), reteica: sectionFor("reteica"),
  };
  const groups = documentGroups(docs, cutoff, postable);
  const originals = new Map([...groups, ...documentGroups(historical, cutoff, postable)]);
  const entries = new Map<string, LedgerFact[]>();
  for (const line of ledger) {
    if (!isPracticed(line.family)) continue;
    sections[line.family].bookCents += line.valueCents;
    // Las dos patas de una reversa nunca se compensan antes de abrirlas.
    const key = groupKey(line.source, line.dateIso.slice(0, 10), line.accountCode, line.family);
    append(entries, key + "|" + line.entryId, line);
  }

  // Dos comprobantes para un mismo grupo diario son ambiguos. No asignar
  // un documento a ambos, ni escoger por coincidencia de importe.
  const counts = new Map<string, number>();
  const reversals = new Map<string, number>();
  // Una reversa se contabiliza como manual. Para separar lo practicado de
  // lo pagado importa el origen del asiento que revierte, no su signo.
  const origin = (l: LedgerFact) => l.reversal?.source ?? l.source;
  const isWithholding = (source: string) => source === "expense" || source === "purchase";
  function link(l: LedgerFact) {
    const source = origin(l);
    const day = l.reversal ? l.reversal.day : l.dateIso.slice(0, 10);
    if (!day || !isWithholding(source)) return null;
    return groupKey(source, day, l.accountCode, l.family);
  }
  for (const [l] of entries.values()) {
    const k = link(l);
    const byGroup = l.reversal ? reversals : counts;
    if (k) byGroup.set(k, (byGroup.get(k) ?? 0) + 1);
  }
  for (const lines of entries.values()) {
    const l = lines[0]!;
    if (!isPracticed(l.family)) continue;
    const section = sections[l.family];
    const key = link(l);
    const matches = key ? (l.reversal ? originals : groups).get(key) : null;
    const sign = l.reversal ? -1 : 1;
    const attrs = {
      dateIso: l.dateIso, source: origin(l), accountName: l.accountName,
      entryId: l.entryId, voucher: l.voucher, voided: l.voided, reversal: !!l.reversal,
    };
    if (key && matches && (l.reversal ? reversals : counts).get(key) === 1 &&
        lines.every((x) => x.valueCents * sign > 0) &&
        matches.reduce((s, r) => s + r.valorCents, 0) === lines.reduce((s, r) => s + sign * r.valueCents, 0)) {
      for (const doc of matches) {
        section.rows.push({
          ...doc, ...attrs, key: l.entryId + ":" + doc.key,
          valorCents: sign * doc.valorCents, baseCents: doc.baseCents == null ? null : sign * doc.baseCents,
        });
      }
      if (!l.reversal) groups.delete(key);
    } else {
      const target = isWithholding(attrs.source) ? section.rows : section.movements;
      for (const line of lines) {
        target.push({
          ...attrs, key: line.key, family: l.family, accountCode: l.accountCode,
          party: line.party, nit: line.nit, document: null, internal: false, href: null,
          conceptName: null, baseCents: null, rate: null, calculated: false,
          valorCents: line.valueCents, mismatch: isWithholding(attrs.source) || (!!line.reversal && !line.reversal.source),
        });
      }
    }
  }
  for (const rows of groups.values()) {
    for (const doc of rows) sections[doc.family].pending.push({ ...doc, mismatch: true });
  }
  return sections;
}
