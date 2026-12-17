import { beforeEach, describe, expect, it, vi } from "vitest";

const SECRET = "BC-SECRET-VALID9-xyZ9";

const m = vi.hoisted(() => ({
  auth: vi.fn(),
  findUnique: vi.fn(),
  update: vi.fn(),
  recordAuditEvent: vi.fn(),
}));

vi.mock("@/lib/secureApi", () => ({ secureApi: (handler: unknown) => handler }));
vi.mock("@/auth", () => ({ auth: m.auth }));
vi.mock("@/lib/auditLog", () => ({ recordAuditEvent: m.recordAuditEvent }));
vi.mock("@/lib/db", () => ({
  db: {
    restaurant: {
      findUnique: m.findUnique,
      update: m.update,
    },
  },
}));

import { POST } from "./route";

const params = { params: Promise.resolve({ id: "r1" }) };
const admin = { user: { id: "admin-1", email: "a@m.co", role: "platform_admin" } };

const post = async (body: unknown) => {
  const res = await POST(
    new Request("http://localhost/api/admin/restaurants/r1/terminal-business-code", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    params,
  );
  const text = await res.text();
  return {
    status: res.status,
    text,
    json: JSON.parse(text) as Record<string, unknown>,
    headers: res.headers,
  };
};

beforeEach(() => {
  vi.clearAllMocks();
  m.auth.mockResolvedValue(admin);
  m.findUnique.mockResolvedValue({
    id: "r1",
    name: "Demo",
    kushkiMerchantId: "6f1c0f7a2b9d4e3c8a5b1d2e3f4a5b6c",
    kushkiPublicKey: "pk_live_9a8b7c6d5e4f3a2b1c0d",
    cloudTerminalBusinessCode: "old-key-stored-9",
  });
  m.update.mockResolvedValue({});
});

describe("POST /api/admin/restaurants/[id]/terminal-business-code", () => {
  it("sin sesión → 403", async () => {
    m.auth.mockResolvedValue(null);
    expect((await post({ businessCode: SECRET })).status).toBe(403);
    expect(m.update).not.toHaveBeenCalled();
  });

  it.each(["operator", "group_admin", "mesero"])(
    "rol %s → 403",
    async (role) => {
      m.auth.mockResolvedValue({ user: { id: "u", email: "u@x.co", role } });
      expect((await post({ businessCode: SECRET })).status).toBe(403);
      expect(m.update).not.toHaveBeenCalled();
    },
  );

  it("comercio inexistente → 404", async () => {
    m.findUnique.mockResolvedValue(null);
    expect((await post({ businessCode: SECRET })).status).toBe(404);
  });

  it("JSON inválido o body no parseable → 400", async () => {
    const res = await POST(
      new Request("http://localhost/api/admin/restaurants/r1/terminal-business-code", {
        method: "POST",
        body: "not-json",
      }),
      params,
    );
    expect(res.status).toBe(400);
    expect(m.update).not.toHaveBeenCalled();
  });

  it("longitud > 64 → 400", async () => {
    expect((await post({ businessCode: "x".repeat(65) })).status).toBe(400);
    expect(m.update).not.toHaveBeenCalled();
  });

  it("guarda y devuelve sólo la máscara con Cache-Control no-store", async () => {
    const { status, json, text, headers } = await post({
      businessCode: `  ${SECRET}  `,
    });
    expect(status).toBe(200);
    expect(json).toEqual({ ok: true, masked: "••••xyZ9" });
    expect(headers.get("Cache-Control")).toBe("no-store");
    expect(text).not.toContain(SECRET);
    expect(JSON.stringify(m.recordAuditEvent.mock.calls)).not.toContain(SECRET);
    expect(m.update).toHaveBeenCalledWith({
      where: { id: "r1" },
      data: { cloudTerminalBusinessCode: SECRET },
    });
    expect(m.recordAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "restaurant.terminal_business_code.update",
        restaurantId: "r1",
        diff: { before: { configured: true }, after: { configured: true } },
      }),
    );
  });

  it("rechaza el Merchant ID del comercio", async () => {
    const mid = "6f1c0f7a2b9d4e3c8a5b1d2e3f4a5b6c";
    expect(await post({ businessCode: mid })).toMatchObject({
      status: 400,
      json: { error: "business_code_is_merchant_id" },
    });
    expect(m.update).not.toHaveBeenCalled();
  });

  it("rechaza la llave pública del comercio", async () => {
    const pk = "pk_live_9a8b7c6d5e4f3a2b1c0d";
    expect(await post({ businessCode: pk })).toMatchObject({
      status: 400,
      json: { error: "business_code_is_public_key" },
    });
    expect(m.update).not.toHaveBeenCalled();
  });

  it("vacío o null borra y masked null", async () => {
    expect(await post({ businessCode: "" })).toMatchObject({
      status: 200,
      json: { ok: true, masked: null },
    });
    expect(await post({ businessCode: null })).toMatchObject({
      status: 200,
      json: { ok: true, masked: null },
    });
    expect(m.update).toHaveBeenCalledWith({
      where: { id: "r1" },
      data: { cloudTerminalBusinessCode: null },
    });
  });

  it("no escribe el secreto en console.log/warn/error", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const out = await post({ businessCode: SECRET });
    expect(out.text).not.toContain("VALID9");
    expect(log).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
    expect(err).not.toHaveBeenCalled();
    log.mockRestore();
    warn.mockRestore();
    err.mockRestore();
  });
});