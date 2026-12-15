import { test, expect } from "@playwright/test";
import { PrismaClient } from "@prisma/client";
import { createCipheriv, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import bcrypt from "bcryptjs";
import es from "../messages/es.json";

/**
 * Regresión del hilo de WhatsApp: la burbuja estaba declarada dentro de
 * ChatThread, así que cada sondeo (5 s) y cada tecla del compositor la
 * desmontaban. El audio volvía a 0:00, el visor de imagen se cerraba solo y
 * las imágenes se volvían a pedir y descifrar sin parar.
 *
 * Aquí se reproduce una nota de voz de 20 s mientras se escribe y pasan
 * varios sondeos: el mismo nodo <audio> sigue montado y sonando, la imagen
 * se pide una sola vez y el visor ampliado sobrevive a un sondeo.
 *
 * Requiere una instancia LOCAL (PLAYWRIGHT_BASE_URL) con la misma base
 * desechable (DATABASE_URL `mesapay_*test|validation`) y la misma
 * MESAPAY_SECRET_KEY que el servidor. Sólo Chromium (Ogg/Opus).
 */

const database = new URL(process.env.DATABASE_URL ?? "postgres://localhost/invalid");
const isolated = ["localhost", "127.0.0.1"].includes(database.hostname) && /^\/mesapay_[a-z_]*(?:test|validation)$/.test(database.pathname);
const secret = process.env.MESAPAY_SECRET_KEY ?? "";
const db = new PrismaClient();
const password = `Media-${randomUUID()}`;
const email = `wa-media-e2e-${randomUUID()}@example.test`;
const fixtures = join(__dirname, "fixtures", "whatsapp");
let userId = "";
let chatId = "";
let imageId = "";

/** Mismo formato que encryptBytes (iv || tag || datos, AES-256-GCM). */
function seal(data: Buffer) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", Buffer.from(secret, "hex"), iv);
  const enc = Buffer.concat([cipher.update(data), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), enc]);
}

test.use({ launchOptions: { args: ["--autoplay-policy=no-user-gesture-required"] } });

test.beforeAll(async () => {
  if (!isolated || !/^[0-9a-f]{64}$/.test(secret)) return;
  expect(await db.waConnection.count()).toBe(0);
  userId = (await db.user.create({ data: { email, passwordHash: await bcrypt.hash(password, 4), role: "platform_admin" } })).id;
  await db.waConnection.create({ data: { id: "platform", ownerUserId: userId, status: "open", desiredState: "connected" } });
  const chat = await db.waChat.create({ data: { jid: "573001119988@s.whatsapp.net", pnJid: "573001119988@s.whatsapp.net", phoneE164: "+573001119988", kind: "individual" } });
  chatId = chat.id;
  const now = Date.now();
  const add = async (kind: "audio" | "image", minutesAgo: number) => db.waMessage.create({ data: {
    chatId, waMessageId: randomUUID(), fromMe: false, author: "contact", kind, source: "live",
    sentAt: new Date(now - minutesAgo * 60_000),
  } });
  const voice = readFileSync(join(fixtures, "voice-20s.ogg"));
  const audio = await add("audio", 3);
  await db.waMedia.create({ data: { messageId: audio.id, status: "ready", mime: "audio/ogg", ptt: true, durationSeconds: 20,
    bytes: voice.length, sentAt: audio.sentAt, lane: 0, dataEnc: seal(voice) } });
  const photo = readFileSync(join(fixtures, "photo.jpg"));
  const image = await add("image", 2);
  imageId = image.id;
  await db.waMedia.create({ data: { messageId: image.id, status: "ready", mime: "image/jpeg",
    bytes: photo.length, sentAt: image.sentAt, lane: 0, dataEnc: seal(photo) } });
  await db.waChat.update({ where: { id: chatId }, data: { lastMessageAt: image.sentAt } });
});

test.afterAll(async () => {
  if (chatId) await db.waChat.delete({ where: { id: chatId } }).catch(() => {});
  await db.waConnection.deleteMany({ where: { id: "platform", ownerUserId: userId } });
  if (userId) await db.user.delete({ where: { id: userId } }).catch(() => {});
  await db.$disconnect();
});

test("el audio sigue sonando y la imagen no se vuelve a pedir mientras se escribe y llegan sondeos", async ({ page, browserName }) => {
  test.skip(browserName !== "chromium" || !isolated || !userId, "Sólo Chromium con base local desechable y clave");
  test.setTimeout(120_000);
  await page.route(/^https?:\/\//, route => ["localhost", "127.0.0.1"].includes(new URL(route.request().url()).hostname) ? route.continue() : route.abort());
  const imageRequests: string[] = [];
  const polls: string[] = [];
  page.on("request", request => {
    const url = new URL(request.url());
    if (url.pathname.endsWith(`/messages/${imageId}/media`)) imageRequests.push(request.method());
    if (url.pathname === `/api/admin/whatsapp/chats/${chatId}`) polls.push(url.pathname);
  });

  await page.goto("/signin?callbackUrl=%2Fadmin%2Fwhatsapp");
  await page.waitForLoadState("networkidle");
  await page.getByLabel(es.signin.fieldEmail, { exact: true }).fill(email);
  await page.getByLabel(es.signin.fieldPassword, { exact: true }).fill(password);
  await Promise.all([page.waitForURL(url => !url.pathname.startsWith("/signin"), { timeout: 60_000 }), page.locator('button[type="submit"]').click()]);
  await page.goto("/admin/whatsapp");
  await page.getByText("+57 300 111 9988").first().click();

  const audio = page.locator("audio.wa-media-player");
  await audio.waitFor();
  await page.locator(".wa-media-thumb img").evaluate((img: HTMLImageElement) => img.complete || new Promise(r => img.addEventListener("load", r)));
  // Marca en el propio nodo: si React lo desmonta, la marca desaparece.
  await audio.evaluate(async (el: HTMLAudioElement & { probe?: string }) => { el.probe = "montado"; await el.play(); });
  const pollsBefore = polls.length;

  const composer = page.getByPlaceholder(es.adminWhatsapp.composer.placeholder);
  for (const word of ["Hola", " Ana,", " ya", " escuché", " tu", " nota", " de", " voz", " y", " te", " cuento."]) {
    await composer.pressSequentially(word, { delay: 60 });
    await page.waitForTimeout(800);
  }
  await expect.poll(() => polls.length - pollsBefore, { timeout: 20_000 }).toBeGreaterThanOrEqual(2);

  const state = await audio.evaluate((el: HTMLAudioElement & { probe?: string }) => ({ probe: el.probe, paused: el.paused, time: el.currentTime }));
  expect(state.probe).toBe("montado");
  expect(state.paused).toBe(false);
  expect(state.time).toBeGreaterThan(8);
  expect(await composer.inputValue()).toBe("Hola Ana, ya escuché tu nota de voz y te cuento.");
  expect(imageRequests).toEqual(["GET"]);

  // El visor ampliado sobrevive a un sondeo y la imagen no se vuelve a pedir.
  await page.locator(".wa-media-thumb").click();
  await page.locator(".wa-media-dialog img").waitFor();
  const pollsOpen = polls.length;
  await expect.poll(() => polls.length - pollsOpen, { timeout: 15_000 }).toBeGreaterThanOrEqual(1);
  await expect(page.locator(".wa-media-dialog")).toBeVisible();
  expect(imageRequests.length).toBeLessThanOrEqual(2);
  await page.keyboard.press("Escape");
  await expect(page.locator(".wa-media-dialog")).toHaveCount(0);

  // La ayuda de «Excluir» (#687) sigue funcionando junto a los adjuntos, con
  // el cursor y con el foco, y no se pierde con los sondeos.
  const exclude = page.locator(".wa-thread-head").getByRole("button", { name: es.adminWhatsapp.thread.exclude });
  const hint = page.locator(".wa-thread-head .wa-hint");
  await expect(hint).toHaveText(es.adminWhatsapp.thread.excludeHint);
  await exclude.hover();
  await expect(hint).toBeVisible();
  await page.mouse.move(0, 0);
  await expect(hint).toBeHidden();
  await exclude.focus();
  await expect(hint).toBeVisible();
  await expect(exclude).toHaveAttribute("aria-describedby", (await hint.getAttribute("id"))!);
  expect(await audio.evaluate((el: HTMLAudioElement & { probe?: string }) => el.probe)).toBe("montado");
});
