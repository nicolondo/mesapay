import { createHash } from "node:crypto";
import { Prisma, type BillingCustomer } from "@prisma/client";
import { db } from "./db";
import { normalizeCedula } from "./customerIdentity";
import { createMagicOnlyPassword } from "./dinerPassword";
import { hashMagicLinkToken } from "./magicLink";

type Identity = Pick<BillingCustomer, "id" | "restaurantId" | "email" | "docType" | "docNumber">;

export function recipientHash(email: string) {
  return createHash("sha256").update(email.trim().toLowerCase()).digest("hex");
}

// Incluye el documento de la ficha incluso si la cuenta no tiene cédula.
// Cambiar nombre o condiciones comerciales no exige un nuevo canje.
export function customerIdentityHash(customer: Identity) {
  return createHash("sha256").update(JSON.stringify([
    customer.restaurantId, customer.id, customer.email.trim().toLowerCase(),
    customer.docType, normalizeCedula(customer.docNumber),
  ])).digest("hex");
}

/** El GET no acredita nada. Una sola transacción reclama el token y acredita el buzón. */
export async function consumeDinerLink(restaurantId: string, token: string) {
  const tokenHash = hashMagicLinkToken(token);
  return db.$transaction(async (tx) => {
    // Mismo orden de bloqueos que al emitir: comensal antes que enlace.
    const [diner] = await tx.$queryRaw<{
      emailVerifiedAt: Date | null; passwordHash: string;
      id: string; email: string; cedula: string | null; recipientHash: string | null;
    }[]>`
      SELECT d.id, d.email, d.cedula, d."emailVerifiedAt", d."passwordHash", l."recipientHash"
      FROM "Diner" d JOIN "DinerMagicLink" l ON l."dinerId" = d.id
      WHERE d."restaurantId" = ${restaurantId} AND d."disabledAt" IS NULL
        AND l."tokenHash" = ${tokenHash} FOR UPDATE OF d`;
    if (!diner || (diner.recipientHash && diner.recipientHash !== recipientHash(diner.email))) return null;

    const now = new Date();
    const claimed = await tx.dinerMagicLink.updateMany({
      where: { tokenHash, dinerId: diner.id, usedAt: null, expiresAt: { gt: now } },
      data: { usedAt: now },
    });
    if (!claimed.count) return null;
    // Enlaces previos a la migración: permiten entrar, nunca acreditar un correo.
    let passwordHash = diner.passwordHash;
    if (diner.recipientHash) {
      // Un registro anterior al primer canje pudo hacerlo otra persona.
      // Una ficha añadida después no cambia el titular del buzón ya probado.
      if (!diner.emailVerifiedAt) {
        passwordHash = await createMagicOnlyPassword();
        await tx.dinerSession.updateMany({
          where: { dinerId: diner.id, revokedAt: null }, data: { revokedAt: now },
        });
      }
      const matches = await tx.$queryRaw<Identity[]>`
        SELECT id, "restaurantId", email, "docType", "docNumber" FROM "BillingCustomer"
        WHERE "restaurantId" = ${restaurantId} AND NOT "selfService"
          AND lower(trim(email)) = ${diner.email.trim().toLowerCase()} LIMIT 2 FOR SHARE`;
      const unique = matches.length === 1 ? matches[0] : null;
      const customer = unique && (diner.cedula === null ||
        normalizeCedula(diner.cedula) === normalizeCedula(unique.docNumber)) ? unique : null;
      await tx.diner.update({
        where: { id: diner.id, restaurantId },
        data: {
          passwordHash, emailVerifiedAt: now,
          billingCustomerId: customer?.id ?? null,
          verifiedCustomerHash: customer ? customerIdentityHash(customer) : null,
        },
      });
    }
    return { id: diner.id, restaurantId, passwordHash };
  });
}

type Link = Identity & Pick<BillingCustomer, "discountEnabled" | "discountBps"> & {
  verifiedCustomerHash: string;
  cedula: string | null;
};

/** Tanto la ficha del operador como el pedido usan la misma comprobación.
 * El FK por sí solo nunca concede el descuento. El borrado lo deja en null. */
export async function verifiedCustomers(
  tx: Prisma.TransactionClient,
  restaurantId: string,
  scope: { dinerId: string; sessionId?: string } | { customerIds: string[] },
) {
  if ("customerIds" in scope && !scope.customerIds.length) return [];
  const filter = "dinerId" in scope
    ? Prisma.sql`d.id = ${scope.dinerId}`
    : Prisma.sql`c.id IN (${Prisma.join(scope.customerIds)})`;
  // La sesión pudo revocarse entre leer la cookie y abrir la cuenta.
  const liveSession = "sessionId" in scope && scope.sessionId
    ? Prisma.sql`AND EXISTS (SELECT 1 FROM "DinerSession" s WHERE s.id = ${scope.sessionId}
        AND s."dinerId" = d.id AND s."revokedAt" IS NULL)`
    : Prisma.empty;
  const rows = await tx.$queryRaw<Link[]>`
    SELECT c.id, c."restaurantId", c.email, c."docType", c."docNumber",
           c."discountEnabled", c."discountBps", d.cedula, d."verifiedCustomerHash"
    FROM "Diner" d JOIN "BillingCustomer" c ON c.id = d."billingCustomerId"
    WHERE ${filter} ${liveSession} AND d."restaurantId" = ${restaurantId} AND c."restaurantId" = ${restaurantId}
      AND d."disabledAt" IS NULL AND d."emailVerifiedAt" IS NOT NULL AND NOT c."selfService"
      AND lower(trim(c.email)) = lower(trim(d.email))
      AND NOT EXISTS (
        SELECT 1 FROM "BillingCustomer" other WHERE other."restaurantId" = c."restaurantId"
          AND NOT other."selfService" AND other.id <> c.id
          AND lower(trim(other.email)) = lower(trim(c.email))
      )`;
  return rows.filter(row => row.verifiedCustomerHash === customerIdentityHash(row) &&
    (row.cedula === null || normalizeCedula(row.cedula) === normalizeCedula(row.docNumber)));
}
