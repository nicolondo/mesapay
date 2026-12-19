import { db } from "@/lib/db";
import { env } from "@/lib/env";
import { externalId, RappiError, type Rejection } from "./contract";

export interface RappiClient {
  take(store: string, order: string, minutes: number): Promise<void>;
  reject(store: string, order: string, rejection: Rejection): Promise<void>;
  ready(store: string, order: string): Promise<void>;
  handoff(store: string, order: string): Promise<string>;
  events(order: string): Promise<string[]>;
  orders(store: string): Promise<unknown[]>;
}

// /en/api-reference/content/ — orígenes fijos. Ninguna URL del comercio/pedido.
const domains: Record<string, string> = {
  CO: "api.rappi.com.co", MX: "api.rappi.com.mx", BR: "api.rappi.com.br",
  AR: "api.rappi.com.ar", PE: "api.rappi.pe", CL: "api.rappi.cl",
  EC: "api.rappi.com.ec", CR: "api.rappi.co.cr", UY: "api.rappi.com.uy",
};

// Historial v2 (rp_en_getting-started.txt:33-52). No es el host del API RESTS.
const historyDomains: Record<string, string> = {
  CO: "services.rappi.com", MX: "services.mxgrability.rappi.com", BR: "services.rappi.com.br",
  AR: "services.rappi.com.ar", PE: "services.rappi.pe", CL: "services.rappi.cl",
  EC: "services.rappi.com.ec", CR: "services.rappi.co.cr", UY: "services.rappi.com.uy",
};

type Token = { value: string; until: number };
type Config = {
  mode: "dev" | "production";
  country: string;
  clientId?: string;
  clientSecret?: string;
};

// Inyectar transporte permite probar el protocolo completo sin resolver dominios.
export function httpClient(cfg: Config, send: typeof fetch): RappiClient {
  const domain = cfg.mode === "dev" ? "api.dev.rappi.com" : domains[cfg.country.toUpperCase()];
  if (!domain || !cfg.clientId || !cfg.clientSecret) throw new RappiError("rappi_not_configured", 503);
  const base = "https://" + domain + "/restaurants/";
  let token: Token | undefined;
  let loading: Promise<Token> | undefined;

  async function login(): Promise<Token> {
    // Obtener credenciales es repetible. No repetir mutaciones ni el GET que consume READY.
    for (let i = 0; i < 3; i++) {
      if (i) await new Promise(resolve => setTimeout(resolve, 100 * 2 ** (i - 1)));
      try {
        const res = await send(base + "auth/v1/token/login/integrations/", {
          method: "POST", redirect: "error", cache: "no-store", signal: AbortSignal.timeout(4000),
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ client_id: cfg.clientId, client_secret: cfg.clientSecret }),
        });
        if (res.status >= 500) continue;
        if (!res.ok) break;
        const data = await res.json();
        if (typeof data.access_token !== "string" || !data.access_token ||
            !Number.isSafeInteger(data.expires_in) || data.expires_in <= 0) break;
        return { value: data.access_token, until: Date.now() + data.expires_in * 1000 - Math.min(60000, data.expires_in * 100) };
      } catch { /* timeout/red: nunca propagar cuerpo ni cabeceras */ }
    }
    throw new RappiError("rappi_auth", 502);
  }

  async function request(method: string, store: string, suffix = "", body?: unknown) {
    const url = base + "orders/v1/stores/" + externalId.parse(store) + "/orders" + suffix;
    return authorized(url, method, body);
  }

  async function authorized(url: string, method: string, body?: unknown) {
    for (let auth = 0; auth < 2; auth++) {
      if (!token || token.until <= Date.now()) {
        loading ??= login().finally(() => { loading = undefined; });
        token = await loading;
      }
      const current = token;
      const res = await send(url, {
        method, cache: "no-store", redirect: "error", signal: AbortSignal.timeout(6000),
        headers: { "x-authorization": "Bearer " + current.value, "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      }).catch(() => { throw new RappiError("rappi_uncertain", 502); });
      if (res.status === 401) {
        if (current === token) token = undefined;
        continue;
      }
      if (res.status === 200 || (url.endsWith("/reject") && res.status === 202)) return res;
      // RESTS sólo documenta "Invalid state transition", no prueba un take.
      if (method !== "GET" && res.status === 400) throw new RappiError("rappi_transition", 502);
      if (res.status >= 400 && res.status < 500 && res.status !== 408)
        throw new RappiError("rappi_refused", 502);
      throw new RappiError("rappi_uncertain", 502);
    }
    throw new RappiError("rappi_auth", 502);
  }

  const path = (id: string) => "/" + externalId.parse(id);
  return {
    async take(store, order, minutes) {
      await request("PUT", store, path(order) + "/cooking_time/" + minutes + "/take");
    },
    async reject(store, order, { reason, additional_info }) {
      await request("PUT", store, path(order) + "/cancel_type/" + reason + "/reject",
        { description: reason, additional_info });
    },
    async ready(store, order) {
      await request("POST", store, path(order) + "/ready-for-pickup");
    },
    // rp_en_api-reference_orders-rests-api_.txt:1235-1322
    async handoff(store, order) {
      const response = await request("GET", store, path(order) + "/handoff");
      const data = await response.json().catch(() => null);
      if (String(data?.order_id) !== order || String(data?.store_id) !== store
        || typeof data?.product_confirmation_code !== "string" || !data.product_confirmation_code
        || data.product_confirmation_code.length > 64) throw new RappiError("rappi_bad_response", 502);
      return data.product_confirmation_code;
    },
    async events(order) {
      const host = cfg.mode === "dev" ? "microservices.dev.rappi.com" : historyDomains[cfg.country.toUpperCase()];
      if (!host) throw new RappiError("rappi_not_configured", 503);
      const url = "https://" + host + "/api/v2/restaurants-integrations-public-api/orders" + path(order) + "/events";
      const res = await authorized(url, "GET");
      const data: unknown = await res.json().catch(() => null);
      if (!Array.isArray(data) || data.some(e => typeof e?.event !== "string"))
        throw new RappiError("rappi_bad_response", 502);
      return data.map(e => e.event);
    },
    async orders(store) {
      const res = await request("GET", store);
      const data: unknown = await res.json().catch(() => null);
      if (!Array.isArray(data)) throw new RappiError("rappi_bad_response", 502);
      return data;
    },
  };
}

const clients = new Map<string, RappiClient>();
export async function platformClient(country: string | null): Promise<RappiClient> {
  if ((await db.platformConfig.findUnique({ where: { id: "singleton" }, select: { rappiPaused: true } }))?.rappiPaused)
    throw new RappiError("rappi_not_configured", 503);
  const mode = env.RAPPI_MODE;
  if (mode === "mock" && env.NODE_ENV !== "production") {
    return { async take() {}, async reject() {}, async ready() {}, async handoff() { return "0375"; }, async events() { return []; }, async orders() { return []; } };
  }
  if (env.NODE_ENV !== "production" || mode === "mock" || mode === "off" || !country)
    throw new RappiError("rappi_not_configured", 503);
  const cached = clients.get(country);
  if (cached) return cached;
  const client = httpClient({ mode, country, clientId: env.RAPPI_CLIENT_ID, clientSecret: env.RAPPI_CLIENT_SECRET }, fetch);
  clients.set(country, client);
  return client;
}
