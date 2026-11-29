// Accept only the dedicated local CRM validation database/port pairs.
import assert from "node:assert/strict";
import { randomBytes, createHash } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import bcrypt from "bcryptjs";
import { PrismaClient } from "@prisma/client";
import { chromium } from "@playwright/test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const allowedTargets = new Map([
  ["/mesapay_crm_origen_validation", "http://localhost:3602"],
  ["/mesapay_crm_mcp_validation", "http://localhost:3597"],
  ["/mesapay_crm_mcp_nocad_validation", "http://localhost:3598"],
]);
const target = new URL(process.env.DATABASE_URL);
assert.equal(target.host, "127.0.0.1:5545");
const base = allowedTargets.get(target.pathname);
assert.ok(base, "dedicated CRM validation database required");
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
let clientId, userId, sellerId;
const sellerEmail = "sales-" + email;
try {
  const admin = await db.user.create({
    data: {
      email,
      role: "platform_admin",
      passwordHash: await bcrypt.hash(password, 10),
    },
  });
  userId = admin.id;
  sellerId = (
    await db.user.create({
      data: {
        email: sellerEmail,
        role: "comercial",
        passwordHash: admin.passwordHash,
        countryCode: "CO",
      },
    })
  ).id;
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
  for (const invalid of [
    { redirect_uri: callback + "/other" },
    { resource: base + "/another-resource" },
  ]) {
    assert.equal(
      (await form(auth.token_endpoint, { ...exchange, ...invalid })).status,
      400,
    );
  }
  const issued = await form(auth.token_endpoint, exchange);
  assert.equal(issued.status, 200);
  const initial = await issued.json();
  const rotate = (token) =>
    form(auth.token_endpoint, {
      grant_type: "refresh_token",
      client_id: clientId,
      refresh_token: token,
    });
  async function listTools(access, expectedStatus) {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: "Bearer " + access,
        Accept: "application/json, text/event-stream",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    assert.equal(res.status, expectedStatus);
    if (expectedStatus === 200)
      assert.equal((await res.json()).result.tools.length, 16);
  }
  // Age the grant well beyond its previous lifetime, including the date read
  // by the old release. A still-current refresh must work after years of inactivity.
  const grant = await db.crmMcpGrant.findFirstOrThrow({
    where: { userId, clientId },
  });
  assert.equal(grant.authorizationExpiresAt, null);
  await db.crmMcpGrant.update({
    where: { id: grant.id },
    data: {
      createdAt: new Date("2000-01-01T00:00:00Z"),
      legacyExpiresAt: new Date("2000-02-01T00:00:00Z"),
    },
  });
  assert.equal(initial.expires_in, 3600);
  await listTools(initial.access_token, 200);
  const refresh = await rotate(initial.refresh_token);
  assert.equal(refresh.status, 200);
  const tokens = await refresh.json();
  await listTools(initial.access_token, 200);
  // Move only the original access token past its expiry in the isolated database.
  await db.crmMcpToken.update({
    where: {
      accessHash: createHash("sha256")
        .update(initial.access_token)
        .digest("base64url"),
    },
    data: { accessExpiresAt: new Date(Date.now() - 1) },
  });
  await listTools(initial.access_token, 401);
  // Outside replay retention even a hash awaiting the next sweep is unknown.
  await db.crmMcpToken.update({
    where: {
      refreshHash: createHash("sha256")
        .update(initial.refresh_token)
        .digest("base64url"),
    },
    data: { rotatedAt: new Date("2001-01-01T00:00:00Z") },
  });
  assert.equal((await rotate(initial.refresh_token)).status, 400);
  await listTools(tokens.access_token, 200);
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
  const { lead } = await call("crear_prospecto", { name, countryCode: "CO", dataSource: "web_research" });
  assert.equal(lead.createdVia, "mcp");
  assert.equal((await call("ver_prospecto", { id: lead.id })).origen, "ai_web");

  assert.equal(
    (await call("crear_prospecto", { name, countryCode: "CO", dataSource: "web_research" })).dupes[0].id,
    lead.id,
  );
  await call("editar_prospecto", {
    id: lead.id,
    priority: "a",
    dataSource: "apollo",
    assignedToUserId: sellerId,
  });
  assert.ok((await call("buscar_prospectos", { origen: "apollo", texto: name })).some(row => row.id === lead.id));
  const reassignment = await db.auditEvent.findFirstOrThrow({
    where: {
      actorUserId: userId,
      kind: "crm.lead.reassign",
      targetId: lead.id,
    },
  });
  assert.equal(reassignment.diff.before.assignedToUserId, userId);
  assert.equal(reassignment.diff.after.assignedToUserId, sellerId);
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
  async function authorizeAdmin() {
    await page.goto(auth.authorization_endpoint + "?" + params);
    await page.locator('button[value="allow"]').click();
    await page.waitForURL((u) => u.pathname === "/test-crm-callback");
    const issued = await form(auth.token_endpoint, {
      ...exchange,
      code: new URL(page.url()).searchParams.get("code"),
    });
    assert.equal(issued.status, 200);
    return issued.json();
  }
  const replayGrant = await authorizeAdmin();
  const rotated = await rotate(replayGrant.refresh_token);
  assert.equal(rotated.status, 200);
  const replacement = await rotated.json();
  await listTools(replayGrant.access_token, 200);
  await listTools(replacement.access_token, 200);
  assert.equal((await rotate(replayGrant.refresh_token)).status, 400);
  await listTools(replayGrant.access_token, 401);
  await listTools(replacement.access_token, 401);

  const adminGrant = await authorizeAdmin();
  const renewed = await rotate(adminGrant.refresh_token);
  assert.equal(renewed.status, 200);
  const renewedTokens = await renewed.json();
  await listTools(adminGrant.access_token, 200);
  await listTools(renewedTokens.access_token, 200);
  await page.goto(base + "/admin/configuracion");
  const revokeButton = page
    .locator("form")
    .filter({ hasText: email })
    .locator('button[name="grant"]');
  await revokeButton.waitFor();
  await revokeButton
    .locator("..")
    .getByText("No caduca", { exact: true })
    .waitFor();
  await capture(
    page.locator("section").filter({ has: revokeButton }),
    "conectores-admin",
  );
  await revokeButton.click();
  await revokeButton.waitFor({ state: "detached" });
  await listTools(adminGrant.access_token, 401);
  await listTools(renewedTokens.access_token, 401);
  const toggleForm = page
    .locator("form")
    .filter({ has: page.locator('input[name="confirmation"]') });
  async function toggleFlag(enabled) {
    await toggleForm.getByRole("checkbox").check();
    await Promise.all([
      page.waitForResponse(
        (res) =>
          res.request().method() === "POST" &&
          new URL(res.url()).pathname === "/admin/configuracion",
      ),
      toggleForm.locator("button").click(),
    ]);
    assert.equal(
      (
        await db.platformConfig.findUniqueOrThrow({
          where: { id: "singleton" },
        })
      ).crmMcpSalesEnabled,
      enabled,
    );
  }
  await toggleFlag(true);
  const salesPage = await browser.newPage();
  await salesPage
    .context()
    .addCookies([{ name: "MESAPAY_LOCALE", value: "pt", url: base }]);
  await salesPage.route(callback + "*", (route) =>
    route.fulfill({ body: "OK" }),
  );
  async function authorizeSeller(login) {
    await salesPage.goto(auth.authorization_endpoint + "?" + params);
    if (login) {
      await salesPage.locator('input[type="email"]').fill(sellerEmail);
      await salesPage.locator('input[type="password"]').fill(password);
      await salesPage.locator('button[type="submit"]').click();
    }
    await salesPage.locator('button[value="allow"]').click();
    await salesPage.waitForURL((u) => u.pathname === "/test-crm-callback");
    const res = await form(auth.token_endpoint, {
      ...exchange,
      code: new URL(salesPage.url()).searchParams.get("code"),
    });
    assert.equal(res.status, 200);
    return res.json();
  }
  const salesGrants = [
    await authorizeSeller(true),
    await authorizeSeller(false),
  ];
  await listTools(salesGrants[0].access_token, 401);
  assert.equal((await rotate(salesGrants[0].refresh_token)).status, 400);
  const salesClient = new Client({ name: "sales-validation", version: "1" });
  await salesClient.connect(
    new StreamableHTTPClientTransport(url, {
      requestInit: {
        headers: { Authorization: "Bearer " + salesGrants[1].access_token },
      },
    }),
  );
  assert.match(salesClient.getInstructions(), /Gerencie prospectos/);
  await salesClient.close();
  await page.reload();
  const sellerButtons = page
    .locator("form")
    .filter({ hasText: sellerEmail })
    .locator('button[name="grant"]');
  assert.equal(await sellerButtons.count(), 1);
  await sellerButtons.first().click();
  await sellerButtons.first().waitFor({ state: "detached" });
  for (const grant of salesGrants) {
    assert.equal(
      (
        await fetch(url, {
          headers: { Authorization: "Bearer " + grant.access_token },
        })
      ).status,
      401,
    );
    assert.equal(
      (
        await form(auth.token_endpoint, {
          grant_type: "refresh_token",
          client_id: clientId,
          refresh_token: grant.refresh_token,
        })
      ).status,
      400,
    );
  }
  const beforePassword = await authorizeSeller(false);
  const reset = await page.request.post(
    base + "/api/admin/users/" + sellerId + "/password",
    {
      data: { password: random() },
    },
  );
  assert.equal(reset.status(), 200);
  await listTools(beforePassword.access_token, 401);
  assert.equal((await rotate(beforePassword.refresh_token)).status, 400);
  await page.reload();
  const sellerRows = page.locator("form").filter({ hasText: sellerEmail });
  assert.equal(await sellerRows.count(), 1);
  await sellerRows.getByText(/Revocado el/).waitFor();
  assert.equal(await sellerButtons.count(), 0);
  await capture(sellerRows, "conector-revocado");
  await toggleFlag(false);
  assert.equal(
    await db.auditEvent.count({
      where: { actorUserId: userId, kind: "crm.mcp.sales_access" },
    }),
    2,
  );
  await page.goto(base + "/admin/ayuda/conectar-crm");
  const article = page.getByRole("article");
  await article.getByText(/La autorización no caduca/).waitFor();
  await capture(article, "ayuda-conectar-crm");

  const restricted = await authorizeAdmin();
  await db.user.update({
    where: { id: userId },
    data: { disabledAt: new Date() },
  });
  await listTools(restricted.access_token, 401);
  assert.equal((await rotate(restricted.refresh_token)).status, 400);
  await db.user.update({
    where: { id: userId },
    data: { disabledAt: null, role: "operator" },
  });
  await listTools(restricted.access_token, 401);
  assert.equal((await rotate(restricted.refresh_token)).status, 400);
  await db.user.update({
    where: { id: userId },
    data: { role: "platform_admin" },
  });
  // Restoring the role cannot resurrect the revoked authorization.
  await listTools(restricted.access_token, 401);

  console.log("OAuth, PKCE, refresh, CRM writes, audit and revocation passed.");
} finally {
  await browser.close();
  if (userId) {
    await db.crmLead.deleteMany({ where: { createdByUserId: userId } });
    await db.auditEvent.deleteMany({
      where: {
        OR: [
          { actorUserId: userId },
          {
            kind: "crm.mcp.session_revoked",
            targetId: { in: [userId, sellerId] },
          },
        ],
      },
    });
    await db.user.delete({ where: { id: userId } });
  }
  if (sellerId) await db.user.delete({ where: { id: sellerId } });
  if (clientId) await db.crmMcpClient.delete({ where: { id: clientId } });
  await db.$disconnect();
}
