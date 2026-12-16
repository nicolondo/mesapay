import type { Prisma } from "@prisma/client";
import { createHash } from "node:crypto";
import { db } from "./db";

type Options = { tx: Prisma.TransactionClient; now: Date };

function bucketFor(subject: string, seconds: number, options?: Options) {
  const bucket = Math.floor((options?.now.getTime() ?? Date.now()) / (seconds * 1000));
  const key = createHash("sha256").update(`${subject}:${bucket}`).digest("hex");
  const expiresAt = new Date((bucket + 2) * seconds * 1000);
  return { key, expiresAt };
}

// Consultar el mismo contador sin reservar un uso ni crear una fila.
export async function rateLimitAvailable(subject: string, limit: number, seconds: number, options: Options) {
  const { key } = bucketFor(subject, seconds, options);
  const current = await options.tx.rateLimitBucket.findUnique({ where: { key }, select: { hits: true } });
  return (current?.hits ?? 0) < limit;
}

/** Usos registrados en la ventana actual (incluidos los rechazados). */
export async function rateLimitHits(subject: string, seconds: number, options: Options) {
  const { key } = bucketFor(subject, seconds, options);
  const current = await options.tx.rateLimitBucket.findUnique({ where: { key }, select: { hits: true } });
  return current?.hits ?? 0;
}

/** Devuelve una unidad reservada que no llegó a usarse. */
export async function rateLimitRefund(subject: string, seconds: number, options: Options) {
  const { key } = bucketFor(subject, seconds, options);
  await options.tx.rateLimitBucket.updateMany({ where: { key, hits: { gt: 0 } }, data: { hits: { decrement: 1 } } });
}

export async function rateLimit(subject: string, limit: number, seconds: number, options?: Options): Promise<boolean> {
  const { key, expiresAt } = bucketFor(subject, seconds, options);
  const result = await (options?.tx ?? db).rateLimitBucket.upsert({ where: { key }, create: { key, expiresAt, hits: 1 }, update: { hits: { increment: 1 } }, select: { hits: true } });
  return result.hits <= limit;
}
