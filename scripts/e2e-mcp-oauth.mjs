// Runs exclusively against the isolated demo database and server on port 3597.
import assert from "node:assert/strict";
import { randomBytes, createHash } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import bcrypt from "bcryptjs";
import { PrismaClient } from "@prisma/client";
import { chromium } from "@playwright/test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const base = "http://localhost:3597";
const target = new URL(process.env.DATABASE_URL);
assert.equal(target.host, "127.0.0.1:5545");
assert.equal(target.pathname, "/mesapay_crm_mcp_validation");
assert.equal(process.env.APP_PUBLIC_BASE_URL, base);
assert.equal(process.env.KUSHKI_MODE, "mock");
const db = new PrismaClient();
const browser = await chromium.launch();
const callback = base + "/test-crm-callback";
const random = () => randomBytes(32).toString("base64url");
const verifier = random();
const state = random();
const password = random();
const email = `mcp-${random().toLowerCase()}@example.invalid`;
let clientId, userId;
try {
  const admin = await db.user.create({
    data: {
      email,
      role: "platform_admin",
      passwordHash: await bcrypt.hash(password, 10),
    },
  });
  userId = admin.id;
  const url = new URL("/api/mcp-crm/mcp", base);
  const probe = await fetch(url);
  assert.equal(probe.status, 401);
  const prm = new URL(
    /resource_metadata="([^"]+)"/.exec(
      probe.headers.get("www-authenticate"),
    )[1],
  );
  assert.equal(prm.origin, base);
  const metadata = await (await fetch(prm)).json();
  assert.equal(metadata.resource, url.href);
  assert.deepEqual(metadata.authorization_servers, [base]);
  const auth = await (
    await fetch(base + "/.well-known/oauth-authorization-server")
  ).json();
  for (const key of [
    "token_endpoint",
    "registration_endpoint",
    "authorization_endpoint",
    "revocation_endpoint",
  ])
    assert.equal(new URL(auth[key]).origin, base);
  const reg = await fetch(auth.registration_endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: "Integration test",
      redirect_uris: [callback],
    }),
  });
  assert.equal(reg.status, 201);
  clientId = (await reg.json()).client_id;
  const page = await browser.newPage();
  async function capture(locator, name) {
    const directory = process.argv[2];
    if (!directory) return;
    await mkdir(directory, { recursive: true });
    await locator.screenshot({ path: join(directory, name + ".png") });
  }
  page.setDefaultTimeout(60000);
  await page.route(callback + "*", (route) => route.fulfill({ body: "OK" }));
  const params = new URLSearchParams({
    client_id: clientId,
    state,
    redirect_uri: callback,
    response_type: "code",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
    resource: url.href,
  });
  await page.goto(auth.authorization_endpoint + "?" + params);
  await page.locator('input[type="email"]').fill(email);
  await page.locator('input[type="password"]').fill(password);
  await page.locator('button[type="submit"]').click();
  await page.locator('button[value="allow"]').waitFor();
  await capture(page.locator("main").last(), "consentimiento");
  await page.locator('button[value="allow"]').click();
  await page.waitForURL((u) => u.pathname === "/test-crm-callback");
  const result = new URL(page.url()).searchParams;
  assert.ok(result.get("state") === state);
  const form = (url, fields) =>
    fetch(url, { method: "POST", body: new URLSearchParams(fields) });
  const exchange = {
    client_id: clientId,
    redirect_uri: callback,
    grant_type: "authorization_code",
    resource: url.href,
    code: result.get("code"),
    code_verifier: verifier,
  };
  assert.equal(
    (await form(auth.token_endpoint, { ...exchange, code_verifier: random() }))
      .status,
    400,
  );
  const issued = await form(auth.token_endpoint, exchange);
  assert.equal(issued.status, 200);
  const initial = await issued.json();
  const refresh = await form(auth.token_endpoint, {
    grant_type: "refresh_token",
    client_id: clientId,
    refresh_token: initial.refresh_token,
  });
  assert.equal(refresh.status, 200);
  const tokens = await refresh.json();
  const client = new Client({ name: "crm-validation", version: "1" });
  await client.connect(
    new StreamableHTTPClientTransport(url, {
      requestInit: {
        headers: { Authorization: "Bearer " + tokens.access_token },
      },
    }),
  );
  const listed = await client.listTools();
  assert.equal(listed.tools.length, 16);
  async function call(name, args) {
    const res = await client.callTool({ name, arguments: args });
    assert.ok(!res.isError, name + " failed");
    return JSON.parse(res.content[0].text);
  }
  const name = "Test " + random();
  const { lead } = await call("crear_prospecto", { name, countryCode: "CO" });
  assert.equal(
    (await call("crear_prospecto", { name, countryCode: "CO" })).dupes[0].id,
    lead.id,
  );
  await call("editar_prospecto", { id: lead.id, priority: "a" });
  await call("cambiar_etapa", {
    id: lead.id,
    stage: "perdido",
    lostReason: "Test",
  });
  const { contact } = await call("agregar_contacto", {
    id: lead.id,
    name: "Test",
  });
  await call("editar_contacto", { id: contact.id, isPrimary: true });
  await call("registrar_actividad", {
    id: lead.id,
    type: "email",
    content: "Test",
  });
  const startsAt = new Date(Date.now() + 86400000).toISOString();
  const endsAt = new Date(Date.now() + 90000000).toISOString();
  const { appointment } = await call("crear_cita", {
    leadId: lead.id,
    title: "Test",
    startsAt,
  });
  await call("reagendar_cita", { id: appointment.id, startsAt, endsAt });
  await call("cancelar_cita", { id: appointment.id });
  await call("completar_cita", { id: appointment.id });
  const detail = await call("ver_prospecto", { id: lead.id });
  assert.equal(detail.appointments[0].status, "done");
  assert.equal(detail.contacts[0].isPrimary, true);
  assert.ok(detail.activities.some((a) => a.type === "stage_change"));
  assert.ok((await call("resumen_embudo", {})).etapas.perdido > 0);
  assert.equal(
    await db.auditEvent.count({
      where: { actorUserId: userId, kind: "crm.mcp.write" },
    }),
    10,
  );
  await client.close();
  await form(auth.revocation_endpoint, {
    client_id: clientId,
    token: tokens.refresh_token,
  });
  assert.equal(
    (
      await fetch(url, {
        headers: { Authorization: "Bearer " + tokens.access_token },
      })
    ).status,
    401,
  );
  assert.equal((await form(auth.token_endpoint, exchange)).status, 400);
  await page.goto(auth.authorization_endpoint + "?" + params);
  await page.locator('button[value="allow"]').click();
  await page.waitForURL((u) => u.pathname === "/test-crm-callback");
  const second = await form(auth.token_endpoint, { ...exchange, code: new URL(page.url()).searchParams.get("code") });
  assert.equal(second.status, 200);
  const secondToken = (await second.json()).access_token;
  await page.goto(base + "/admin/configuracion");
  const revokeButton = page.locator('button[name="grant"]');
  await revokeButton.waitFor();
  await capture(page.locator("section").filter({ has: revokeButton }), "conectores-admin");
  await revokeButton.click();
  await revokeButton.waitFor({ state: "detached" });
  assert.equal((await fetch(url, { headers: { Authorization: "Bearer " + secondToken } })).status, 401);
  console.log("OAuth, PKCE, refresh, CRM writes, audit and revocation passed.");
} finally {
  await browser.close();
  if (userId) {
    await db.crmLead.deleteMany({ where: { createdByUserId: userId } });
    await db.auditEvent.deleteMany({ where: { actorUserId: userId } });
    await db.user.delete({ where: { id: userId } });
  }
  if (clientId) await db.crmMcpClient.delete({ where: { id: clientId } });
  await db.$disconnect();
}
