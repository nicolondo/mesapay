import { NextResponse, type NextRequest } from "next/server";
import { appOrigin } from "@/lib/http/publicOrigin";

const baseHost = (process.env.APP_BASE_DOMAIN ?? "mesapay.co").toLowerCase().split(":")[0];

function under(path: string, root: string) {
  return path === root || path.startsWith(root + "/");
}

const connectorPaths = [
  "/api/mcp-crm",
  "/api/crm-oauth",
  "/crm-connector",
  "/.well-known/oauth-authorization-server",
  "/.well-known/oauth-protected-resource",
];

function rewrite(req: NextRequest, pathname: string) {
  // skipProxyUrlNormalize conserva el origen exacto del listener en req.url.
  // Usar nextUrl.clone() aquí volvería a convertir 127.0.0.1 en localhost.
  const destination = new URL(req.url);
  destination.pathname = pathname;
  return NextResponse.rewrite(destination);
}

// Alias del escaparate. /cuenta es una raíz de la app; la cuenta del
// comensal ya tiene sus enlaces canónicos bajo /t/<slug>/cuenta.
const storefrontPaths = ["/menu", "/order", "/pay"];

export function middleware(req: NextRequest) {
  const host = (req.headers.get("host") ?? "").toLowerCase().replace(/:\d+$/, "");
  const { pathname, searchParams } = req.nextUrl;

  if (connectorPaths.some((root) => under(pathname, root))) {
    const issuer = new URL(appOrigin());
    return host === issuer.hostname ? NextResponse.next() : new NextResponse(null, { status: 404 });
  }

  const admin = host === "admin." + baseHost;
  if (admin && pathname === "/") return rewrite(req, "/admin");
  if (admin || host === "www." + baseHost || !host.endsWith("." + baseHost)) {
    const res = NextResponse.next();
    const tenant = searchParams.get("tenant");
    if (tenant) res.headers.set("x-tenant-slug", tenant);
    return res;
  }

  const slug = host.slice(0, -(baseHost.length + 1));
  if (!/^[a-z0-9-]+$/.test(slug)) return new NextResponse(null, { status: 404 });
  const storefront = pathname === "/" || storefrontPaths.some((root) => under(pathname, root));
  const res = storefront
    ? rewrite(req, "/t/" + slug + (pathname === "/" ? "" : pathname))
    : NextResponse.next();
  res.headers.set("x-tenant-slug", slug);
  return res;
}

export const config = {
  matcher: ["/((?!_next/).*)"],
};
