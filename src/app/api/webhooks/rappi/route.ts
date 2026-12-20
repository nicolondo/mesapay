import { after } from "next/server";
import { secureApi } from "@/lib/secureApi";
import { readBounded, signatureParts } from "@/lib/rappi/payload";
import { receive } from "@/lib/rappi/receive";
import { RappiError } from "@/lib/rappi/contract";

export const runtime = "nodejs";
// nginx reemplaza X-Real-IP. Contar fallos por proceso evita que una ráfaga
// sin firma llene PostgreSQL o que los PING válidos agoten el cupo.
const failures = new Map<string, { until: number; count: number }>();
export const POST = secureApi(async (req: Request) => {
  const ip = req.headers.get("x-real-ip")?.slice(0, 64) ?? "unattributed";
  const now = Date.now();
  try {
    const signature = req.headers.get("Rappi-Signature");
    if (!signatureParts(signature) || !req.body) throw new RappiError("unauthorized", 401);
    const ping = await receive(await readBounded(req), signature, undefined, after);
    return ping ? Response.json({ status: "OK", description: "Store on" }) : new Response(null, { status: 200 });
  } catch (error) {
    if (error instanceof RappiError && [401, 413].includes(error.status)) {
      const current = failures.get(ip);
      // Una IP de Rappi puede servir a muchas tiendas. Sólo limitar fallos,
      // después de haber dado a un cuerpo firmado la oportunidad de verificar.
      if (current && current.until > now && current.count >= 120)
        return new Response(null, { status: 429, headers: { "Retry-After": "60" } });
      if (current && current.until > now) current.count++;
      else {
        if (failures.size >= 4096) failures.delete(failures.keys().next().value!);
        failures.set(ip, { until: now + 60000, count: 1 });
      }
    }
    // No devolver ni registrar el cuerpo, tienda, firma o diagnóstico de Prisma.
    return new Response(null, { status: error instanceof RappiError ? error.status : 503 });
  }
});
