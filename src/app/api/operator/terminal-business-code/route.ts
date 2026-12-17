import { secureApi } from "@/lib/secureApi";
import { NextResponse } from "next/server";

/**
 * La Llave Privada Card Present solo la configura el administrador de
 * plataforma (Admin › comercio › Pagos). Esta ruta ya no escribe.
 */
async function POSTHandler() {
  return NextResponse.json({ error: "forbidden" }, { status: 403 });
}

export const POST = secureApi(POSTHandler);