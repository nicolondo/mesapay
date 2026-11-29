import { expect, test } from "@playwright/test";

// Ejecutar contra un build de producción con next start -H 127.0.0.1.
test.skip(!/^http:\/\/(localhost|127\.0\.0\.1):/.test(process.env.PLAYWRIGHT_BASE_URL ?? ""), "Requiere un servidor local");

test("nginx termina TLS y Next resuelve el admin en el mismo proceso", async ({ request }) => {
  const headers = { Host: "admin.mesapay.co", "X-Forwarded-Proto": "https", "X-Real-IP": "127.0.0.1", "X-Forwarded-For": "127.0.0.1" };
  const res = await request.get("/", { headers, maxRedirects: 0 });
  expect(res.status()).toBe(307);
  expect(res.headers().location).toBe("/signin?callbackUrl=/admin");
  expect((await request.get("/signin", { headers })).status()).toBe(200);
  expect((await request.get("/api/version", { headers })).status()).toBe(200);
  expect((await request.get("/restaurants", { headers })).status()).toBe(404);
  expect((await request.get("/api/mcp-crm/mcp", { headers })).status()).toBe(404);
});

test("las API de la aplicación se resuelven en el host del comercio", async ({ request }) => {
  const headers = { Host: "tienda.mesapay.co", "X-Forwarded-Proto": "https" };
  const version = await request.get("/api/version", { headers });
  expect(version.status()).toBe(200);
  expect(await version.json()).toHaveProperty("buildId");
  expect((await request.get("/api/mcp-crm/mcp", { headers })).status()).toBe(404);
  expect((await request.get("/api/auth/session", {
    headers: { ...headers, Host: "a.b.mesapay.co" },
  })).status()).toBe(404);
});
