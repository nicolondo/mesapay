import { secureApi } from "@/lib/secureApi";
import { readBounded } from "@/lib/rappi/payload";
import { receive } from "@/lib/rappi/receive";
import { RappiError } from "@/lib/rappi/contract";

export const runtime = "nodejs";
export const POST = secureApi(async (req: Request) => {
  try {
    const ping = await receive(await readBounded(req), req.headers.get("Rappi-Signature"));
    return ping ? Response.json({ status: "OK", description: "Store on" }) : new Response(null, { status: 200 });
  } catch (error) {
    // No devolver ni registrar el cuerpo, tienda, firma o diagnóstico de Prisma.
    return new Response(null, { status: error instanceof RappiError ? error.status : 503 });
  }
});
