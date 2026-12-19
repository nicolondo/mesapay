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
  if (!parsed.success) return null;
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
  return {
    deliveryMethod: d.delivery_method ?? null,
    paymentMethod: d.payment_method ?? null,
    restaurantCash: d.payment_method === "cash" && ["marketplace", "pickup"].includes(d.delivery_method ?? ""),
    totals: d.totals, discounts: d.discounts ?? [], deliveryDiscount: d.delivery_discount ?? null,
    items: d.items.map(x => parseLine(x, 0, 1)), placeAt: d.place_at ?? null,
    minMinutes: d.min_cooking_time || null, maxMinutes: d.max_cooking_time || null,
    cookingMinutes: d.cooking_time || null,
  };
}
