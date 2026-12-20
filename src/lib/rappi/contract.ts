import { z } from "zod";

export class RappiError extends Error {
  constructor(readonly code: string, readonly status = 409) {
    super(code);
  }
}

export const externalId = z.union([
  z.string().regex(/^\d{1,40}$/),
  z.number().int().nonnegative().transform(String),
]);

// /en/managing-user-orders-rests-api/ — List of Accepted Cancellation Types
const identifier = z.string().trim().min(1).max(200);
const identity = z.enum(["SKU", "RAPPI", "RAPPI/SKU"]);
const amounts = { received_value: z.number(), expected_value: z.number() };
const rejection = z.discriminatedUnion("reason", [
  z.object({
    reason: z.enum(["STORE_CLOSED", "POS_OFFLINE", "POS_INTERNAL_ERROR", "INTEGRATOR_ERROR",
      "ORDER_CHARGES_INCORRECT", "ORDER_DISCOUNTS_INCORRECT", "OUTSIDE_DELIVERY_AREA",
      "CUSTOMER_INFO_INCORRECT"]),
    additional_info: z.object({}).strict().default({}),
  }),
  z.object({
    reason: z.enum(["ITEM_STOCKOUT", "ITEM_NOT_FOUND"]),
    additional_info: z.object({ items: z.array(identifier).min(1).max(100), identity_type: identity }),
  }),
  z.object({
    reason: z.literal("DELIVERY_METHOD_NOT_SUPPORTED"),
    additional_info: z.object({ received_value: identifier, available_options: z.array(identifier).max(30) }),
  }),
  z.object({ reason: z.literal("ORDER_TOTAL_INCORRECT"), additional_info: z.object(amounts) }),
  z.object({
    reason: z.literal("ITEM_PRICE_INCORRECT"),
    additional_info: z.object({
      offending_items: z.array(z.object({ identifier, identity_type: identity, ...amounts })).min(1).max(100),
    }),
  }),
]);

export function deviceId(req: Request) {
  return z.uuid().safeParse(req.headers.get("X-Rappi-Device")).data ?? null;
}

export const actionSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("ack"), notice: z.enum(["accepted","rejected","expired","cancelled"]) }),
  z.object({ action: z.literal("accept"), minutes: z.number().int().min(1).max(360) }),
  z.object({ action: z.literal("reject"), rejection }),
  z.object({ action: z.literal("ready") }),
  z.object({ action: z.literal("sync") }),
  z.object({ action: z.literal("discard") }),
  z.object({ action: z.literal("check"), attempt: z.uuid() }),
  z.object({ action: z.literal("resolve"), attempt: z.uuid(), confirmed: z.boolean() }),
]);
export type Action = z.infer<typeof actionSchema>;
export type Rejection = z.infer<typeof rejection>;

export const mappingSchema = z.object({
  kind: z.enum(["product", "topping"]),
  by: z.enum(["id", "sku", "name"]),
  value: identifier,
  menuItemId: identifier,
  modifierId: identifier.optional(),
  optionLabel: identifier.optional(),
}).refine(m => m.kind === "product" ? !m.modifierId && !m.optionLabel : !!m.modifierId && !!m.optionLabel);
