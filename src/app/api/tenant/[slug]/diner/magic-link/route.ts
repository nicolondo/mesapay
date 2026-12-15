import { Prisma, type BillingCustomer, type Diner } from "@prisma/client";
import { secureApi } from "@/lib/secureApi";
import { NextResponse } from "next/server";
import { z } from "zod";
import { getLocale } from "next-intl/server";
import { db } from "@/lib/db";
import { sendMagicLinkEmail } from "@/lib/mailer";
import { resolveTenantId } from "@/lib/dinerTenant";
import { createMagicOnlyPassword } from "@/lib/dinerPassword";
import { rateLimit } from "@/lib/rateLimit";
import { isValidCedula, normalizeCedula, resolveLoginIdentifier, type LoginIdentifier } from "@/lib/customerIdentity";
import {
  generateMagicLinkToken,
  hashMagicLinkToken,
  MAGIC_LINK_TTL_MS,
} from "@/lib/magicLink";

const BASE_URL = process.env.NEXTAUTH_URL ?? "https://mesapay.co";
const WINDOW_SECONDS = 15 * 60;
const schema = z.object({ identifier: z.string().trim().min(1).max(160) });
type Identifier = Exclude<LoginIdentifier, { kind: "invalid" }>;
type Account = Pick<Diner, "id" | "email" | "name" | "disabledAt">;
type Customer = Pick<BillingCustomer, "customerName" | "email" | "docNumber" | "docType">;

function maskEmail(email: string) {
  const [local, domain] = email.split("@");
  return `${local.length > 1 ? local[0] : ""}•••${local.length > 2 ? local.at(-1) : ""}@${domain}`;
}

function limited() {
  const seconds = WINDOW_SECONDS - Math.floor(Date.now() / 1000) % WINDOW_SECONDS;
  return NextResponse.json({ error: "rate_limited" }, {
    status: 429, headers: { "Retry-After": String(seconds) },
  });
}

async function resolveAccount(tx: Prisma.TransactionClient, restaurantId: string, id: Identifier) {
  // Serializa también la sustitución de enlaces cuando ya existe la cuenta.
  async function lockAccount(key: Identifier) {
    const filter = key.kind === "email"
      ? Prisma.sql`"email" = ${key.value}`
      : Prisma.sql`"cedula" = ${key.value}`;
    const [account] = await tx.$queryRaw<Account[]>`
      SELECT id, email, name, "disabledAt" FROM "Diner"
      WHERE "restaurantId" = ${restaurantId} AND ${filter} FOR UPDATE`;
    return account;
  }

  const existing = await lockAccount(id);
  if (existing) return existing;

  // Igualdad literal (incluidos % y _). Admite documentos antiguos con
  // separadores, con la misma normalización ASCII que normalizeCedula.
  const filter = id.kind === "email"
    ? Prisma.sql`lower(trim(email)) = ${id.value}`
    : Prisma.sql`upper(regexp_replace("docNumber", '[^0-9a-zA-Z]', '', 'g')) = ${id.value}`;
  const matches = await tx.$queryRaw<Customer[]>`
    SELECT "customerName", email, "docNumber", "docType" FROM "BillingCustomer"
    WHERE "restaurantId" = ${restaurantId} AND ${filter} LIMIT 2`;
  if (matches.length !== 1) return null;
  const customer = matches[0];
  const email = customer.email?.trim().toLowerCase();
  if (!z.email().safeParse(email).success) return null;
  const emailKey = { kind: "email", value: email } as const;
  if (id.kind === "cedula") {
    const account = await lockAccount(emailKey);
    if (account) return account;
    // Una ficha por documento puede compartir buzón con otra persona.
    const sameEmail = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM "BillingCustomer"
      WHERE "restaurantId" = ${restaurantId} AND lower(trim(email)) = ${email} LIMIT 2`;
    if (sameEmail.length !== 1) return null;
  }

  const cedula = customer.docType !== "NIT" && isValidCedula(customer.docNumber)
    ? normalizeCedula(customer.docNumber) : null;
  const data = {
    restaurantId, email, name: customer.customerName, marketingOptIn: false,
    passwordHash: await createMagicOnlyPassword(),
  };
  // ON CONFLICT DO NOTHING mantiene viva la transacción si ganó otra
  // solicitud. Si la cédula pertenece a otra cuenta, nunca la reasignamos.
  const inserted = await tx.diner.createMany({ data: [{ ...data, cedula }], skipDuplicates: true });
  if (!inserted.count && cedula) {
    await tx.diner.createMany({ data: [data], skipDuplicates: true });
  }
  return lockAccount(emailKey);
}

async function POSTHandler(
  req: Request,
  { params }: { params: Promise<{ slug: string }> },
) {
  const { slug } = await params;
  const restaurantId = await resolveTenantId(slug);
  if (!restaurantId) {
    return NextResponse.json({ error: "unknown_tenant" }, { status: 404 });
  }

  const ip = req.headers.get("x-real-ip") ?? "unattributed";
  if (!await rateLimit(`magic:${restaurantId}:ip:${ip}`, 5, WINDOW_SECONDS)) return limited();
  const parsed = schema.safeParse(await req.json().catch(() => null));
  const id = resolveLoginIdentifier(parsed.data?.identifier);
  if (id.kind === "invalid" || (id.kind === "email" && !z.email().safeParse(id.value).success)) {
    return NextResponse.json({ error: "invalid_identifier" }, { status: 400 });
  }
  if (!await rateLimit(`magic:${restaurantId}:${id.kind}:${id.value}`, 3, WINDOW_SECONDS)) return limited();

  const locale = await getLocale();
  const token = generateMagicLinkToken();
  const tokenHash = hashMagicLinkToken(token);
  const diner = await db.$transaction(async (tx) => {
    const account = await resolveAccount(tx, restaurantId, id);
    if (!account || account.disabledAt) return account;
    await tx.dinerMagicLink.updateMany({
      where: { dinerId: account.id, usedAt: null },
      data: { usedAt: new Date() },
    });
    await tx.dinerMagicLink.create({
      data: {
        tokenHash,
        dinerId: account.id,
        expiresAt: new Date(Date.now() + MAGIC_LINK_TTL_MS),
      },
    });
    return account;
  });
  if (!diner) return NextResponse.json({ error: "not_found" }, { status: 404 });
  if (diner.disabledAt) return NextResponse.json({ error: "account_disabled" }, { status: 403 });

  const sent = await sendMagicLinkEmail(
    { email: diner.email, name: diner.name },
    `${BASE_URL}/t/${slug}/cuenta/enlace/${token}`,
    locale,
  ).catch(() => false);
  if (!sent) {
    await db.dinerMagicLink.updateMany({
      where: { dinerId: diner.id, tokenHash, usedAt: null },
      data: { usedAt: new Date() },
    });
    return NextResponse.json({ error: "email_failed" }, { status: 502 });
  }
  return NextResponse.json({ ok: true, sentTo: maskEmail(diner.email) });
}

export const POST = secureApi(POSTHandler);
