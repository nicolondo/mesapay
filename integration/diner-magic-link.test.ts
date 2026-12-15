import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { createDinerSession, getDiner } from "@/lib/dinerSession";
import { POST as magic } from "@/app/api/tenant/[slug]/diner/magic-link/route";
import { POST as login } from "@/app/api/tenant/[slug]/diner/login/route";
import { POST as password } from "@/app/api/tenant/[slug]/diner/password/route";

const url = new URL(process.env.DATABASE_URL ?? "postgresql://localhost/invalid");
if (!["127.0.0.1", "localhost"].includes(url.hostname) || !/^\/mesapay_.*(?:test|validation)$/.test(url.pathname)) {
  throw new Error("Isolated local database required");
}
const send = vi.hoisted(() => vi.fn());
const jar = new Map<string, string>();
vi.mock("@/lib/mailer", () => ({ sendMagicLinkEmail: send }));
vi.mock("@/lib/activeRestaurant", () => ({ getActiveContext: vi.fn() }));
vi.mock("next-intl/server", () => ({ getLocale: async () => "es" }));
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => ({ value: jar.get(name) }),
    set: (name: string, value: string) => jar.set(name, value),
  }),
}));

const slug = "magic-" + randomUUID();
const other = slug + "-other";
let restaurantId: string;
let otherId: string;
beforeAll(async () => {
  restaurantId = (await db.restaurant.create({ data: { slug, name: "Local" } })).id;
  otherId = (await db.restaurant.create({ data: { slug: other, name: "Otro" } })).id;
});
beforeEach(() => {
  jar.clear();
  send.mockReset().mockResolvedValue(true);
});
afterAll(async () => {
  await db.restaurant.deleteMany({ where: { slug: { in: [slug, other] } } });
  await db.$disconnect();
});

function post(endpoint: "magic-link" | "login" | "password", data: object, tenant = slug, ip: string = randomUUID()) {
  const handler = { "magic-link": magic, login, password }[endpoint];
  return handler(new Request(`http://localhost/api/tenant/${tenant}/diner/${endpoint}`, {
    method: "POST", headers: { "x-real-ip": ip }, body: JSON.stringify(data),
  }), { params: Promise.resolve({ slug: tenant }) });
}

function customer(docNumber: string, email: string, tenant = restaurantId) {
  return db.billingCustomer.create({
    data: { restaurantId: tenant, customerName: "Ana", email, docType: "CC", docNumber },
  });
}

it("crea una cuenta y deja un único enlace activo ante solicitudes simultáneas por documento y correo", async () => {
  // Las fichas admiten correos de hasta 160 caracteres, también al
  // volver a entrar con la contraseña recién definida.
  const email = "ana@" + "a".repeat(60) + "." + "b".repeat(60) + ".test";
  await customer("12.345.678", email.toUpperCase());
  await customer("12345678", email, otherId);
  const results = await Promise.all([
    post("magic-link", { identifier: "12-345 678" }),
    post("magic-link", { identifier: email }),
  ]);
  expect(results.map(r => r.status)).toEqual([200, 200]);
  expect(send.mock.calls.map(([user]) => user.email)).toEqual([email, email]);
  const accounts = await db.diner.findMany({ where: { restaurantId, email } });
  expect(accounts).toHaveLength(1);
  const [account] = accounts;
  expect(account).toMatchObject({ name: "Ana", marketingOptIn: false, cedula: "12345678" });
  expect(await db.diner.count({ where: { restaurantId: otherId, email } })).toBe(0);
  const links = await db.dinerMagicLink.findMany({ where: { dinerId: account.id } });
  expect(links).toHaveLength(2);
  expect(links.filter(link => !link.usedAt)).toHaveLength(1);

  const newPassword = "prueba-temporal";
  expect((await post("login", { identifier: email, password: newPassword })).status).toBe(401);
  expect((await post("password", { newPassword })).status).toBe(401);
  const sessionId = await createDinerSession(account);
  expect(await getDiner(otherId)).toBeNull();
  expect((await post("password", { newPassword })).status).toBe(200);
  expect((await getDiner(restaurantId))?.sessionId).not.toBe(sessionId);
  expect((await post("password", { newPassword })).status).toBe(400);
  expect((await post("login", { identifier: email, password: newPassword })).status).toBe(200);
});

it("no toma la cédula ocupada ni deja una llave activa tras fallo de envío", async () => {
  const email = "nueva@example.test";
  await customer("999888", email);
  await db.diner.create({ data: { restaurantId, cedula: "999888", email: "previa@example.test", passwordHash: "x" } });
  send.mockResolvedValueOnce(false);
  expect((await post("magic-link", { identifier: email })).status).toBe(502);
  const account = await db.diner.findUniqueOrThrow({ where: { restaurantId_email: { restaurantId, email } } });
  expect(account.cedula).toBeNull();
  const links = await db.dinerMagicLink.findMany({ where: { dinerId: account.id } });
  expect(links).toHaveLength(1);
  expect(links[0].usedAt).toBeInstanceOf(Date);
});

it("rechaza correos compartidos y datos exclusivos de otro local", async () => {
  const email = "shared@example.test";
  await customer("200001", email);
  await customer("200002", email.toUpperCase());
  await customer("200003", "otro@example.test", otherId);
  for (const identifier of [email, "200001", "200003", "otro@example.test"]) {
    expect((await post("magic-link", { identifier })).status).toBe(404);
  }
  expect(await db.diner.count({ where: { restaurantId, email } })).toBe(0);
  expect(send).not.toHaveBeenCalled();
});

it("bloquea la ficha cuyo correo pertenece a una cuenta con otra cédula", async () => {
  const email = "victima@example.test";
  const account = await db.diner.create({
    data: { restaurantId, name: "Atacante", cedula: "77777777", email, passwordHash: "x" },
  });
  await customer("11.111.111", email);
  for (const identifier of ["11111111", email]) {
    const res = await post("magic-link", { identifier });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "account_conflict" });
  }
  expect(await db.diner.count({ where: { restaurantId, email } })).toBe(1);
  expect(await db.dinerMagicLink.count({ where: { dinerId: account.id } })).toBe(0);
  expect(send).not.toHaveBeenCalled();
});

it("excluye autoservicio por documento y correo", async () => {
  const email = "autoservicio@example.test";
  await db.billingCustomer.create({
    data: { restaurantId, customerName: "Cliente", docType: "CC", docNumber: "22222222", email, selfService: true },
  });
  for (const identifier of ["22222222", email]) {
    expect((await post("magic-link", { identifier })).status).toBe(404);
  }
  expect(await db.diner.count({ where: { restaurantId, email } })).toBe(0);
  expect(send).not.toHaveBeenCalled();
});

it("reutiliza un correo antiguo con mayúsculas, tanto sin ficha como con documento coincidente", async () => {
  const email = "ABC@sub.MiEmpresa.com.co";
  const account = await db.diner.create({
    data: { restaurantId, email, cedula: "533444", passwordHash: "x" },
  });
  for (const withCustomer of [false, true]) {
    if (withCustomer) await customer("533.444", email.toLowerCase());
    const res = await post("magic-link", { identifier: email.toLowerCase() });
    expect(await res.json()).toEqual({ ok: true, sentTo: "AB***@mi***.com.co" });
  }
  expect(await db.diner.count({ where: { restaurantId, email: { equals: email, mode: "insensitive" } } })).toBe(1);
  expect(await db.dinerMagicLink.count({ where: { dinerId: account.id } })).toBe(2);
});

it("cuenta fallos por identificador y por IP con contadores independientes por restaurante", async () => {
  const ip = randomUUID();
  // Dos minutos en el mismo cuarto de hora: secureApi limita además a 15/min.
  const clock = vi.spyOn(Date, "now");
  const start = Math.floor(Date.now() / 900000) * 900000;
  try {
    for (let i = 0; i < 20; i++) {
      clock.mockReturnValue(start + Math.floor(i / 10) * 60000);
      expect((await post("magic-link", { identifier: String(301000 + i) }, slug, ip)).status).toBe(404);
    }
    expect((await post("magic-link", { identifier: "301021" }, slug, ip)).status).toBe(429);
    expect((await post("magic-link", { identifier: "301021" }, other, ip)).status).toBe(404);
  } finally {
    clock.mockRestore();
  }
  for (const identifier of ["400001", "400-001", "400.001"]) {
    expect((await post("magic-link", { identifier })).status).toBe(404);
  }
  expect((await post("magic-link", { identifier: "400001" })).status).toBe(429);
});
