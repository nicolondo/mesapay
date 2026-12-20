import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import reference from "../../../integration/fixtures/rappi/anexo-pedido-get-orders.json";
import sandbox from "../../../integration/fixtures/rappi/anexo-pedido-sandbox-dev.json";
import { strictT } from "@/test/strictIntl";
import { httpClient } from "./client";
import { actionSchema } from "./contract";
import { cents, envelope, parseOrder, validSignature } from "./payload";

afterEach(() => vi.restoreAllMocks());

describe("contrato de Rappi", () => {
  it.each([reference[0], sandbox])("usa la raíz y los valores presentes sin inferir los ausentes", sample => {
    expect(envelope(sample)).toMatchObject({ storeId: sample.store.internal_id, externalId: sample.order_detail.order_id });
    expect(parseOrder(sample)).toMatchObject({ totals: sample.order_detail.totals, discounts: sample.order_detail.discounts });
    expect(envelope({ order_detail: { ...sample.order_detail, store: sample.store } })).toBeNull();
  });

  it("acepta campos nuevos, descuentos cofinanciados, combos con toppings anidados, SKU nulo y métodos abiertos", () => {
    const detail = sandbox.order_detail;
    const { billing_information, ...base } = detail;
    expect(billing_information).toBeDefined();
    const child = { ...detail.items[0], sku: null, price: 19.35 };
    const items = [{ ...child, combo: true, subitems: [{ ...child, subitems: [child] }] }];
    const discounts = [{ amount_by_partner: 123.45, amount_by_rappi: 0 }, { amount_by_partner: 0, amount_by_rappi: 12.34 }];
    const order_detail = { ...base, delivery_method: "future", payment_method: "new", future: true, discounts, items };
    const result = parseOrder({ ...sandbox, order_detail });
    expect(result).toMatchObject({ deliveryMethod: "future", paymentMethod: "new", restaurantCash: false, discounts });
    expect(result.items[0].subitems[0].subitems[0]).toMatchObject({ sku: null, price: 19.35 });
    expect(parseOrder({ ...sandbox, order_detail: { ...order_detail, billing_information: null } })).toEqual(result);
    expect(cents(19.35)).toBe(1935);
  });

  it("sólo marca el efectivo que recibe el restaurante", () => {
    for (const delivery_method of ["pickup", "marketplace", "delivery", "new"]) {
      const order_detail = { ...sandbox.order_detail, payment_method: "cash", delivery_method };
      expect(parseOrder({ ...sandbox, order_detail }).restaurantCash).toBe(["pickup", "marketplace"].includes(delivery_method));
    }
  });

  it("firma exactamente los bytes y acota también fechas futuras", () => {
    const raw = Buffer.from(' { "nombre" : "Ñ" }\n');
    const t = Math.floor(Date.now()/1000);
    const mac = createHmac("sha256", "secret").update(t + ".").update(raw).digest("hex");
    const header = "t=" + t + ",sign=" + mac;
    expect(validSignature(raw, header, "secret")).toBe(true);
    expect(validSignature(raw, header, "other")).toBe(false);
    expect(validSignature(raw, header, "secret", (t - 301) * 1000)).toBe(false);
    expect(validSignature(raw, header + ",t=" + t, "secret")).toBe(false);
  });

  it("no trata otros eventos ni rutas como cancelaciones o identificadores", () => {
    expect(envelope({ event: "ready_for_pick_up", store_id: "42", order_id: "1" })).toBeNull();
    expect(envelope({ store_id: "../../a" })).toBeNull();
    expect(envelope(reference)).toBeNull();
    expect(envelope({ store_id: "1", ...sandbox })).toBeNull();
  });

  it("valida los 13 motivos y los cuerpos específicos", () => {
    const valid = (reason: string, additional_info?: unknown) =>
      actionSchema.safeParse({ action: "reject", rejection: { reason, additional_info } }).success;
    for (const reason of ["STORE_CLOSED", "POS_OFFLINE", "POS_INTERNAL_ERROR", "INTEGRATOR_ERROR",
      "ORDER_CHARGES_INCORRECT", "ORDER_DISCOUNTS_INCORRECT", "OUTSIDE_DELIVERY_AREA", "CUSTOMER_INFO_INCORRECT"])
      expect(valid(reason)).toBe(true);
    for (const reason of ["ITEM_NOT_FOUND", "ITEM_STOCKOUT"]) {
      expect(valid(reason)).toBe(false);
      expect(valid(reason, { items: ["123"], identity_type: "SKU" })).toBe(true);
    }
    const amounts = { expected_value: 100, received_value: 125 };
    expect(valid("ITEM_PRICE_INCORRECT", { offending_items: [{ identifier: "sku", identity_type: "SKU", ...amounts }] })).toBe(true);
    expect(valid("ORDER_TOTAL_INCORRECT", amounts)).toBe(true);
    expect(valid("DELIVERY_METHOD_NOT_SUPPORTED", { received_value: "a", available_options: ["b"] })).toBe(true);
    expect(valid("OTHER")).toBe(false);
  });

  it.each(["es", "en", "pt"] as const)("catálogo %s", locale => {
    expect(strictT("kitchen", locale)("rappiPickup", { id: "123" })).toBe("Rappi #123");
    expect(strictT("kitchen", locale)("rappiUnmapped")).toBeTruthy();
    expect(strictT("opAdmin", locale)("module_rappi_label")).toBe("Rappi");
    expect(strictT("salesAnalysis", locale)("channel.rappi")).toBe("Rappi");
    expect(strictT("salesAnalysis", locale)("method.rappi")).toBe("Rappi");
    expect(strictT("salesAnalysis", locale)("def.rappi.body")).toContain("Rappi");
  });
});

describe("cliente HTTP aislado", () => {
  const config = { mode: "production" as const, country: "CO", clientId: "id", clientSecret: "fake" };
  it("sin configuración o país válido no intenta red", () => {
    const send = vi.fn();
    expect(() => httpClient({ ...config, clientSecret: "" }, send)).toThrow("rappi_not_configured");
    expect(() => httpClient({ ...config, country: "https://localhost" }, send)).toThrow("rappi_not_configured");
    expect(send).not.toHaveBeenCalled();
  });
  it("comparte login, respeta expires_in y restringe URL y redirects", async () => {
    const time = vi.spyOn(Date, "now").mockReturnValue(100);
    let logins = 0;
    const send = vi.fn<typeof fetch>(async (url, init) => {
      if (init?.method === "POST") {
        expect(url).toBe("https://api.rappi.com.co/restaurants/auth/v1/token/login/integrations/");
        return Response.json({ access_token: String(++logins), expires_in: 10 });
      }
      expect(init?.redirect).toBe("error");
      expect(init?.headers).toMatchObject({ "x-authorization": "Bearer " + logins });
      return Response.json([]);
    });
    const api = httpClient(config, send);
    await Promise.all([api.orders("1"), api.orders("2")]);
    expect(logins).toBe(1);
    time.mockReturnValue(11000);
    await api.orders("1");
    expect(logins).toBe(2);
    await expect(api.orders("../secret")).rejects.toThrow();
    expect(send).toHaveBeenCalledTimes(5);
  });
  it("limita reintentos de autenticación y no repite GET consumidor ni transiciones ambiguas", async () => {
    const send = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ access_token: "ok", expires_in: 1234 }))
      .mockImplementation(async () => new Response(null, { status: 503 }));
    const api = httpClient(config, send);
    await expect(api.orders("1")).rejects.toThrow("rappi_uncertain");
    expect(send).toHaveBeenCalledTimes(3);
    await expect(api.take("1", "2", 10)).rejects.toThrow("rappi_uncertain");
    await expect(api.ready("1", "2")).rejects.toThrow("rappi_uncertain");
    expect(send).toHaveBeenCalledTimes(5);
  });
});
