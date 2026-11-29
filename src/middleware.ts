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

function rewrite(req: NextRequest, prefix: string) {
  // skipProxyUrlNormalize conserva el origen exacto del listener en req.url.
  // Usar nextUrl.clone() aquí volvería a convertir 127.0.0.1 en localhost.
  const destination = new URL(req.url);
  destination.pathname = prefix + destination.pathname;
  return NextResponse.rewrite(destination);
}

const sharedPaths = new Set(["/privacidad", "/terminos", "/sw.js", "/icon.png", "/apple-icon.png"]);
const sharedDirectories = ["/api/manifest", "/fonts", "/icons", "/uploads"];
const adminPaths = ["/admin", "/signin", "/restablecer", "/api/admin", "/api/crm"];

export function middleware(req: NextRequest) {
  const host = (req.headers.get("host") ?? "").toLowerCase().replace(/:\d+$/, "");
  const { pathname, searchParams } = req.nextUrl;

  if (connectorPaths.some((root) => under(pathname, root))) {
    const issuer = new URL(appOrigin());
    return host === issuer.hostname ? NextResponse.next() : new NextResponse(null, { status: 404 });
  }

  if (host === "www." + baseHost || !host.endsWith("." + baseHost)) {
    const res = NextResponse.next();
    const tenant = searchParams.get("tenant");
    if (tenant) res.headers.set("x-tenant-slug", tenant);
    return res;
  }

  if (sharedPaths.has(pathname) || sharedDirectories.some((root) => under(pathname, root))) return NextResponse.next();

  const slug = host.slice(0, -(baseHost.length + 1));
  if (slug === "admin") {
    if (adminPaths.some((root) => under(pathname, root))) return NextResponse.next();
    return rewrite(req, "/admin");
  }

  if (!/^[a-z0-9-]+$/.test(slug)) return new NextResponse(null, { status: 404 });
  const prefix = "/t/" + slug;
  const res = under(pathname, prefix) || under(pathname, "/api/tenant/" + slug)
    ? NextResponse.next()
    : rewrite(req, prefix);
  res.headers.set("x-tenant-slug", slug);
  return res;
}

export const config = {
  matcher: ["/((?!_next/|favicon.ico|api/auth|images/).*)"],
};
