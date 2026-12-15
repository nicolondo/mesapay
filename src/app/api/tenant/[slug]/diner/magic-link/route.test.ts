import { beforeEach, describe, expect, it, vi } from "vitest";
import { hashMagicLinkToken } from "@/lib/magicLink";
import { POST } from "./route";

const m = vi.hoisted(() => ({
  query: vi.fn(), insert: vi.fn(), create: vi.fn(), invalidate: vi.fn(),
  send: vi.fn(), limit: vi.fn(),
}));
vi.mock("@/lib/db", () => {
  const tx = {
    $queryRaw: m.query,
    diner: { createMany: m.insert },
    dinerMagicLink: { create: m.create, updateMany: m.invalidate },
  };
  return { db: { ...tx, $transaction: (fn: (client: typeof tx) => unknown) => fn(tx) } };
});
vi.mock("@/lib/secureApi", () => ({ secureApi: (fn: unknown) => fn }));
vi.mock("@/lib/dinerTenant", () => ({ resolveTenantId: async (slug: string) => slug }));
vi.mock("@/lib/mailer", () => ({ sendMagicLinkEmail: m.send }));
vi.mock("@/lib/rateLimit", () => ({ rateLimit: m.limit }));
vi.mock("next-intl/server", () => ({ getLocale: async () => "es" }));

const diner = { id: "d1", name: "Ana", email: "ana@example.test", cedula: null, disabledAt: null };
const customer = { customerName: "Ana", email: "ANA@example.test", docNumber: "12.345", docType: "CC" };
async function request(identifier: string, slug = "local", ip = "ip1") {
  const response = await POST(new Request(`http://localhost/api/tenant/${slug}/diner/magic-link`, {
    method: "POST", headers: { "x-real-ip": ip }, body: JSON.stringify({ identifier }),
  }), { params: Promise.resolve({ slug }) });
  return { status: response.status, body: await response.json(), retry: response.headers.get("Retry-After") };
}

beforeEach(() => {
  vi.resetAllMocks();
  const counts = new Map<string, number>();
  m.limit.mockImplementation(async (key: string, max: number) => {
    const count = (counts.get(key) ?? 0) + 1;
    counts.set(key, count);
    return count <= max;
  });
  m.query.mockResolvedValue([]);
  m.insert.mockResolvedValue({ count: 1 });
  m.send.mockResolvedValue(true);
});

describe("POST magic-link", () => {
  it("sustituye enlaces previos y enmascara el correo del comensal existente", async () => {
    m.query.mockResolvedValueOnce([diner]);
    expect(await request("12-345")).toMatchObject({
      status: 200, body: { ok: true, sentTo: "an***@ex***.test" },
    });
    expect(m.invalidate).toHaveBeenCalledWith({
      where: { dinerId: diner.id, usedAt: null }, data: { usedAt: expect.any(Date) },
    });
    expect(m.insert).not.toHaveBeenCalled();
    expect(m.send).toHaveBeenCalledWith({ name: "Ana", email: diner.email },
      expect.stringContaining("/t/local/cuenta/enlace/"), "es");
  });

  it.each([
    ["a@x.co", "a***@x***.co"],
    ["ab@familia-rodriguez.com", "a***@fa***.com"],
    ["abc@miempresa.com.co", "ab***@mi***.com.co"],
    ["ana@ventas.empresa.com.co", "an***@em***.com.co"],
  ])("oculta también el dominio de %s al entrar por cédula", async (email, masked) => {
    m.query.mockResolvedValueOnce([{ ...diner, email }]);
    expect((await request("12345")).body.sentTo).toBe(masked);
  });

  it.each(["11111111", "victima@example.test"])("bloquea documentos contradictorios por %s", async (value) => {
    const account = { ...diner, email: "victima@example.test", cedula: "77777777" };
    const record = { ...customer, email: account.email, docNumber: "11.111.111" };
    if (value.includes("@")) m.query.mockResolvedValueOnce([account]).mockResolvedValueOnce([record]);
    else m.query.mockResolvedValueOnce([]).mockResolvedValueOnce([record]).mockResolvedValueOnce([account]);
    expect(await request(value)).toMatchObject({ status: 409, body: { error: "account_conflict" } });
    expect(m.insert).not.toHaveBeenCalled();
    expect(m.create).not.toHaveBeenCalled();
    expect(m.invalidate).not.toHaveBeenCalled();
    expect(m.send).not.toHaveBeenCalled();
  });

  it("comprueba de nuevo la cédula si gana un registro simultáneo", async () => {
    m.query.mockResolvedValueOnce([]).mockResolvedValueOnce([customer])
      .mockResolvedValueOnce([{ ...diner, cedula: "77777777" }]);
    m.insert.mockResolvedValue({ count: 0 });
    expect((await request(diner.email)).status).toBe(409);
    expect(m.send).not.toHaveBeenCalled();
  });

  it("no elige entre dos cuentas antiguas con el mismo correo", async () => {
    m.query.mockResolvedValueOnce([diner, { ...diner, email: diner.email.toUpperCase() }]);
    expect((await request(diner.email)).status).toBe(409);
    expect(m.send).not.toHaveBeenCalled();
  });

  it.each(["ANA@example.test", "12-345"])("crea desde ficha única por %s y usa el correo de la ficha", async (value) => {
    m.query.mockResolvedValueOnce([]).mockResolvedValueOnce([customer]);
    if (!value.includes("@")) m.query.mockResolvedValueOnce([]).mockResolvedValueOnce([{ id: "c" }]);
    m.query.mockResolvedValueOnce([diner]);
    expect((await request(value)).status).toBe(200);
    expect(m.insert).toHaveBeenCalledWith({
      skipDuplicates: true, data: [{
        restaurantId: "local", name: "Ana", email: diner.email, cedula: "12345",
        marketingOptIn: false, passwordHash: expect.stringMatching(/^magic-only:\$2/),
      }],
    });
    expect(m.send.mock.calls[0][0].email).toBe(diner.email);
  });

  it("usa la cuenta que ya tiene el correo de la ficha", async () => {
    m.query.mockResolvedValueOnce([]).mockResolvedValueOnce([customer]).mockResolvedValueOnce([diner]);
    expect((await request("12345")).status).toBe(200);
    expect(m.insert).not.toHaveBeenCalled();
  });

  it.each([
    { rows: [], reason: "sin coincidencia" },
    { rows: [customer, customer], reason: "ambiguo" },
    { rows: [{ ...customer, email: "" }], reason: "sin correo" },
    { rows: [{ ...customer, email: "mal@" }], reason: "correo inválido" },
  ])("devuelve not_found sin crear nada si el cliente es $reason", async ({ rows }) => {
    m.query.mockResolvedValueOnce([]).mockResolvedValueOnce(rows);
    expect(await request(diner.email)).toMatchObject({ status: 404, body: { error: "not_found" } });
    expect(m.insert).not.toHaveBeenCalled();
    expect(m.create).not.toHaveBeenCalled();
    expect(m.send).not.toHaveBeenCalled();
  });

  it("no envía a cuentas deshabilitadas", async () => {
    m.query.mockResolvedValueOnce([{ ...diner, disabledAt: new Date() }]);
    expect(await request(diner.email)).toMatchObject({ status: 403, body: { error: "account_disabled" } });
    expect(m.send).not.toHaveBeenCalled();
    expect(m.create).not.toHaveBeenCalled();
  });

  it.each(["false", "throw"])("si el envío falla (%s), revoca solo el token emitido", async (failure) => {
    m.query.mockResolvedValueOnce([diner]);
    if (failure === "false") m.send.mockResolvedValueOnce(false);
    else m.send.mockRejectedValueOnce(new Error("offline"));
    expect(await request(diner.email)).toMatchObject({ status: 502, body: { error: "email_failed" } });
    const tokenHash = hashMagicLinkToken(m.send.mock.calls[0][1].split("/").pop());
    expect(m.create.mock.calls[0][0].data.tokenHash).toBe(tokenHash);
    expect(m.invalidate).toHaveBeenLastCalledWith({
      where: { dinerId: diner.id, tokenHash, usedAt: null }, data: { usedAt: expect.any(Date) },
    });
  });

  it("no usa datos de otro restaurante", async () => {
    m.query.mockImplementation(async (_sql, tenant) => tenant === "otro" ? [diner] : []);
    expect((await request(diner.email)).status).toBe(404);
    expect(m.send).not.toHaveBeenCalled();
    expect(m.query.mock.calls.map(call => call[1])).toEqual(["local", "local"]);
    expect((await request(diner.email, "otro")).status).toBe(200);
  });

  it("usa el ganador de una carrera de creación y no copia un NIT", async () => {
    m.query.mockResolvedValueOnce([]).mockResolvedValueOnce([{ ...customer, docType: "NIT" }])
      .mockResolvedValueOnce([diner]);
    m.insert.mockResolvedValueOnce({ count: 0 });
    expect((await request(diner.email)).status).toBe(200);
    expect(m.insert.mock.calls[0][0].data[0].cedula).toBeNull();
    expect(m.create.mock.calls[0][0].data.dinerId).toBe(diner.id);
  });

  it("cuenta incluso datos inválidos por IP y restaurante", async () => {
    for (let i = 0; i < 20; i++) {
      expect(await request("x@")).toMatchObject({ status: 400, body: { error: "invalid_identifier" } });
    }
    expect(await request("12345")).toMatchObject({ status: 429, body: { error: "rate_limited" } });
    expect(m.limit).toHaveBeenCalledWith("magic:local:ip:ip1", 20, 900);
    expect((await request("12345", "otro")).status).toBe(404);
  });

  it("limita el identificador normalizado aun desde otras IP", async () => {
    for (const ip of ["a", "b", "c"]) expect((await request("12-345", "local", ip)).status).toBe(404);
    const limited = await request("12345", "local", "d");
    expect(limited.status).toBe(429);
    expect(Number(limited.retry)).toBeGreaterThan(0);
    expect(m.limit).toHaveBeenCalledWith("magic:local:cedula:12345", 3, 900);
    expect((await request("12345", "otro")).status).toBe(404);
  });
});
