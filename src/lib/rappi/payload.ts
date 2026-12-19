import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { externalId, RappiError } from "./contract";

export function signatureParts(header: string | null, now = Date.now()) {
  // /en/webhook-events/. Política local: época Unix en segundos, ±5 minutos.
  const match = /^t=(\d{10}),\s*sign=([0-9a-f]{64})$/i.exec(header ?? "");
  if (!match || Math.abs(now - Number(match[1]) * 1000) > 300000) return false;
  return match;
}

export function validSignature(raw: Buffer, header: string | null, secret: string, now = Date.now()) {
  const match = signatureParts(header, now);
  if (!match) return false;
  const mac = createHmac("sha256", secret).update(match[1] + ".").update(raw).digest();
  return timingSafeEqual(mac, Buffer.from(match[2], "hex"));
}

export async function readBounded(req: Request, limit = 512 * 1024) {
  const reader = req.body?.getReader();
  if (!reader) throw new RappiError("invalid", 400);
  const chunks = [];
  let length = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.byteLength;
    if (length > limit) {
      void reader.cancel().catch(() => {});
      throw new RappiError("too_large", 413);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks, length);
}

const root = z.object({
  store: z.object({ internal_id: externalId }).optional(),
  order_detail: z.object({ order_id: externalId.optional(), store_id: externalId.optional() }).optional(),
  order_id: externalId.optional(),
  store_id: externalId.optional(),
  event: z.string().optional(),
  action: z.string().optional(),
});

export const cancellation = new Set([
  "cancel_by_user", "canceled_with_charge", "cancel_without_charges", "cancel_by_support",
  "cancel_by_support_with_charge", "cancel_by_application_user", "canceled_from_cms",
  "canceled_by_fraud_automation", "canceled_store_closed", "cancel_by_sk_with_charge",
]);

// Un solo receptor. No confiar en query, cabeceras de tipo ni slug para enrutar.
export function envelope(body: unknown) {
  const parsed = root.safeParse(body);
  if (!parsed.success || (!parsed.data.order_detail?.order_id && parsed.data.store)) {
    // Un detalle roto no invalida la identidad firmada de la tienda. No
    // intentar adivinar una tienda si hay dos sobres o un tipo de evento.
    const fallback = z.object({
      store: z.object({ internal_id: externalId }), order_detail: z.unknown(),
      event: z.never().optional(), action: z.never().optional(),
      store_id: z.never().optional(), order_id: z.never().optional(),
    }).safeParse(body);
    if (!fallback.success || !("order_detail" in fallback.data)) return null;
    const id = z.object({ order_id: externalId }).safeParse(fallback.data.order_detail);
    return { storeId: fallback.data.store.internal_id, externalId: id.success ? id.data.order_id : null,
      kind: "NEW_ORDER", cancellation: null };
  }
  const { order_detail: detail, store, store_id, event, action, order_id } = parsed.data;
  if (detail) {
    const cancelled = action === "cancelled";
    const storeId = cancelled ? detail.store_id : store?.internal_id;
    if (!storeId || !detail.order_id || event || order_id || store_id ||
      (action && action !== "scheduled" && !cancelled)) return null;
    const kind = cancelled ? "NEW_ORDER_SCHEDULED_CANCELLED" : action ? "NEW_ORDER_SCHEDULED" : "NEW_ORDER";
    return { storeId, externalId: detail.order_id, kind, cancellation: cancelled ? "cancelled" : null };
  }
  if (!store_id || store || action) return null;
  if (event && order_id && cancellation.has(event))
    return { storeId: store_id, externalId: order_id, kind: "ORDER_EVENT_CANCEL", cancellation: event };
  if (Object.keys(body as object).length === 1)
    return { storeId: store_id, externalId: null, kind: "PING", cancellation: null };
  return null;
}

const money = z.number().nonnegative().max(21474836.47);
export function cents(value: number) {
  return Math.round(money.parse(value) * 100);
}
const tag = z.union([z.string(), z.number().int().transform(String)]).nullish();
const line = z.object({
  id: tag, sku: tag, name: z.string().min(1), comments: z.string().nullish(),
  quantity: z.number().int().min(1).max(10000), price: money,
  type: z.string().nullish(), combo: z.boolean().nullish(),
  subitems: z.array(z.unknown()).nullish(),
});
export type Item = Omit<z.infer<typeof line>, "subitems"> & {
  subitems: Item[];
  mapped?: boolean;
  menuItemId?: string;
  modifierId?: string;
  optionLabel?: string;
};

export function unitWithToppings(item: Item): number {
  return cents(item.price) + item.subitems.reduce((sum, sub) => sum + sub.quantity * unitWithToppings(sub), 0);
}

// rp_en_managing-user-orders_.txt:181-204. El envío no es venta de
// producto. En cofinanciación se suma cada aporte, sin agrupar por título.
export function productSales(items: Item[], discounts: unknown[]) {
  const rappiProductsCents = items.reduce((sum, item) => sum + item.quantity * unitWithToppings(item), 0);
  let rappiPartnerCents = 0;
  for (const row of discounts) {
    if (!row || typeof row !== "object" || ("type" in row && row.type === "shipping")) continue;
    if ("amount_by_partner" in row && row.amount_by_partner != null)
      rappiPartnerCents += cents(money.parse(row.amount_by_partner));
  }
  if (rappiProductsCents > 2147483647 || rappiPartnerCents > 2147483647) throw new RappiError("invalid", 400);
  return { rappiProductsCents, rappiPartnerCents };
}

const detailSchema = z.object({
  order_detail: z.object({
    delivery_method: z.string().nullish(), payment_method: z.string().nullish(),
    totals: z.looseObject({ total_order: money }),
    discounts: z.array(z.unknown()).nullish(), delivery_discount: z.unknown(),
    place_at: z.string().nullish(),
    min_cooking_time: z.number().int().min(0).max(360).nullish(), max_cooking_time: z.number().int().min(0).max(360).nullish(),
    cooking_time: z.number().int().min(0).max(360).nullish(), items: z.array(z.unknown()),
  }),
});

// Sólo etiquetas y cantidades acotadas. Nunca enviar el objeto sin validar
// al mapeador, a la cocina, ni convertir datos del cliente en texto libre.
export function partialOrder(body: unknown) {
  const detail = z.object({ order_detail: z.object({
    totals: z.object({ total_order: money }).catch({ total_order: -1 }).optional(),
    items: z.array(z.unknown()).catch([]),
  }) }).safeParse(body);
  const partialItems: string[] = [];
  const d = detail.success ? detail.data.order_detail : null;
  for (const raw of d?.items.slice(0, 100) ?? []) {
    const result = z.object({ name: z.string(), quantity: z.number().catch(0) }).safeParse(raw);
    if (!result.success) continue;
    const name = Buffer.from(result.data.name.slice(0, 200)).toString().replaceAll("\\0", "").trim();
    if (name) partialItems.push(result.data.quantity ? result.data.quantity + " × " + name : name);
  }
  return { partialItems, total: d?.totals && d.totals.total_order >= 0 ? d.totals : null };
}

export function parseOrder(value: unknown, scheduled = false) {
  const d = detailSchema.parse(value).order_detail;
  let left = 500;
  let unitsLeft = 10000;
  function parseLine(raw: unknown, depth: number, units: number): Item {
    if (depth > 10 || --left < 0) throw new RappiError("invalid", 400);
    const item = line.parse(raw);
    const count = item.quantity * units;
    unitsLeft -= count;
    if (unitsLeft < 0) throw new RappiError("invalid", 400);
    return { ...item, subitems: (item.subitems ?? []).map(x => parseLine(x, depth + 1, count)) };
  }
  if (d.max_cooking_time && d.min_cooking_time && d.min_cooking_time > d.max_cooking_time)
    throw new RappiError("invalid", 400);
  if (!scheduled && !d.items.length) throw new RappiError("invalid", 400);
  const items = d.items.map(x => parseLine(x, 0, 1));
  productSales(items, d.discounts ?? []); // validar límites antes del take
  return {
    deliveryMethod: d.delivery_method ?? null,
    paymentMethod: d.payment_method ?? null,
    restaurantCash: d.payment_method === "cash" && ["marketplace", "pickup"].includes(d.delivery_method ?? ""),
    totals: d.totals, discounts: d.discounts ?? [], deliveryDiscount: d.delivery_discount ?? null,
    items, placeAt: d.place_at ?? null,
    minMinutes: d.min_cooking_time || null, maxMinutes: d.max_cooking_time || null,
    cookingMinutes: d.cooking_time || null,
  };
}
