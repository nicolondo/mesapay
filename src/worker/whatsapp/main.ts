import { PrismaClient } from "@prisma/client";
import { watchRelease } from "./release";

async function main() {
  // Antes del primer import de @/lib/db: el logger por defecto de Prisma
  // puede imprimir argumentos de consultas en errores de validación.
  const prisma = new PrismaClient({ log: [] });
  (globalThis as typeof globalThis & { prisma?: PrismaClient }).prisma = prisma;
  try {
    const fake = process.argv.includes("--fake");
    if (fake) {
      const url = new URL(process.env.DATABASE_URL ?? "");
      if (process.env.NODE_ENV === "production" || !["localhost", "127.0.0.1"].includes(url.hostname) ||
          !/^\/mesapay_[a-z_]*(test|validation)$/.test(url.pathname)) throw new Error("WA_TEST_DATABASE_REQUIRED");
    }
    const { WhatsAppWorker } = await import("./worker");
    const { judgeClient } = await import("@/lib/whatsapp/agent/judge");
    const { claudeClient } = await import("@/lib/whatsapp/agent/client");
    const { summaryClient } = await import("@/lib/whatsapp/agent/summary");
    const worker = new WhatsAppWorker(async epoch => {
      if (fake) {
        const { FakeTransport } = await import("@/lib/whatsapp/fakeTransport");
        return new FakeTransport(true);
      }
      const { BaileysTransport } = await import("@/lib/whatsapp/baileysTransport");
      return new BaileysTransport(epoch);
    }, fake ? undefined : { agent: claudeClient(), judge: judgeClient(), summary: summaryClient() });
    const fatal = () => {
      process.exitCode = 1;
      void worker.fatal();
      // Un recurso retenido por la dependencia que falló no debe dejar
      // un proceso zombi tras el drenado.
      setTimeout(() => process.exit(1), 60_000).unref();
    };
    process.on("uncaughtException", fatal);
    process.on("unhandledRejection", fatal);
    const stop = () => worker.requestStop();
    process.once("SIGTERM", stop);
    process.once("SIGINT", stop);
    const changed = await watchRelease(process.env.WHATSAPP_CURRENT_PATH ?? "/opt/mesapay/current");
    return await worker.run(changed);
  } finally {
    await prisma.$disconnect();
  }
}

// No volcar excepciones de dependencias ni su contexto en journald.
main().then(code => { process.exitCode = code; }).catch(() => {
  console.error("wa:worker_failed");
  process.exitCode = 1;
});
