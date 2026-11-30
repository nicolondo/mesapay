import type { Metadata, Viewport } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { getTranslations } from "next-intl/server";
import { auth, signOut } from "@/auth";
import { ComercialBottomNav } from "./ComercialBottomNav";
import { PushSetup } from "@/app/mesero/PushSetup";
import { ScrollerNavigationReset } from "@/components/ScrollerNavigationReset";
import { CrmNavegacion } from "./CrmNavegacion";
import { FullIntlProvider } from "@/i18n/IntlProviders";

/**
 * Layout server-gated para /comercial/*.
 * Roles: `comercial`, `gerente_comercial`, `platform_admin`.
 *
 * Mobile-first: bottom nav fija <lg, sidebar links en desktop.
 * PWA: app propia "MP CRM" (manifest /api/manifest/comercial, iconos
 * public/icons/crm-*.png generados por scripts/icons/crm-icon.mjs).
 */
export const metadata: Metadata = {
  title: "MP CRM",
  applicationName: "MP CRM",
  manifest: "/api/manifest/comercial",
  // iOS ignora los iconos del manifest y toma el apple-touch-icon. Definir
  // `icons` acá reemplaza POR COMPLETO los del root (Next sólo inyecta
  // src/app/icon.png y apple-icon.png cuando ningún segmento define
  // `icons`), por eso va también el favicon de la sección.
  icons: {
    icon: [{ url: "/icons/crm-192.png", sizes: "192x192", type: "image/png" }],
    apple: [{ url: "/icons/crm-180.png", sizes: "180x180", type: "image/png" }],
  },
  appleWebApp: {
    capable: true,
    title: "MP CRM",
    statusBarStyle: "black-translucent",
  },
};

// Mismo viewport que el root (viewport-fit=cover para el notch en la PWA)
// pero con la barra del sistema en terracota, el color de "MP CRM".
export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
  themeColor: "#C4532B",
};

const CRM_ROLES = new Set(["comercial", "gerente_comercial", "platform_admin"]);

/**
 * Área con sesión del equipo: todo lo que pinta este layout (menús, avisos,
 * banners y la página) recibe el catálogo completo de textos. Ver
 * src/i18n/clientMessages.ts.
 */
export default async function ComercialLayout({ children }: { children: React.ReactNode }) {
  // Se llama como función (no como <ComercialLayoutContent/>) para que redirect() y
  // notFound() sigan saliendo del propio layout, igual que antes.
  return <FullIntlProvider>{await ComercialLayoutContent({ children })}</FullIntlProvider>;
}

async function ComercialLayoutContent({
  children,
}: {
  children: React.ReactNode;
}) {
  const session = await auth();
  if (!session?.user) redirect("/signin?callbackUrl=/comercial");

  const { role } = session.user;
  if (!CRM_ROLES.has(role ?? "")) {
    redirect("/");
  }

  const t = await getTranslations("comercialPortal");
  const tc = await getTranslations("crm");

  const signOutAction = async () => {
    "use server";
    await signOut({ redirectTo: "/" });
  };

  return (
    // crm-app-shell: 100dvh en navegador, 100vh en PWA standalone (ver
    // globals.css). En la PWA de iOS, dvh/fixed dejaban un hueco abajo —
    // el <body> (bone) se asomaba bajo el nav. 100vh en standalone cubre
    // toda la pantalla. El body NO scrollea — scrollea <main>; el nav (en
    // flujo, abajo) queda pegado al borde.
    <div className="crm-app-shell flex flex-col overflow-hidden bg-op-bg text-op-text">
      {/* Scroller. En móvil el header (logo + Salir) va DENTRO y se va con
          el scroll; solo el buscador del pipeline queda fijo. En desktop el
          header es sticky arriba. La zona segura de arriba la reserva
          `.crm-app-shell` (globals.css), FUERA de este scroller: como relleno
          de <main> no tapaba nada y el listado se veía pasar por debajo de la
          barra de estado en la PWA de iOS. */}
      {/* El scroller vive en el layout y conservaría el scroll de la
          pantalla anterior al navegar: se devuelve al inicio por ruta. */}
      <ScrollerNavigationReset scrollerId="crm-content" />
      {/* Clasifica cada navegación confirmada (travesía o push) para el
          listado. Va antes de `{children}`: su render precede al del listado
          en el mismo commit, que es cuando el listado lo lee. */}
      <CrmNavegacion />
      <main
        id="crm-content"
        className="flex flex-1 flex-col overflow-y-auto overscroll-contain"
      >
      {/* Header: logo + nav (desktop) + Salir. Sticky solo en desktop; en
          móvil se va con el scroll. */}
      <header
        className="lg:sticky lg:top-0 z-30 border-b border-op-border bg-op-surface flex items-center justify-between px-4 py-3 lg:px-6"
      >
        <div className="shrink-0">
          <div className="font-mono text-[9px] tracking-[0.18em] uppercase text-terracotta">
            {t("shellTag")}
          </div>
          <div className="font-display text-xl tracking-[-0.015em]">
            {"MESAPAY"}
          </div>
        </div>

        {/* Desktop nav links (lg+) */}
        <nav className="hidden lg:flex items-center gap-6 text-sm">
          <Link
            href="/comercial/hoy"
            className="font-mono text-[11px] tracking-wider uppercase text-op-muted hover:text-op-text transition-colors"
          >
            {tc("navHoy")}
          </Link>
          <Link
            href="/comercial/crm"
            className="font-mono text-[11px] tracking-wider uppercase text-op-muted hover:text-op-text transition-colors"
          >
            {tc("navPipeline")}
          </Link>
          <Link
            href="/comercial/calendario"
            className="font-mono text-[11px] tracking-wider uppercase text-op-muted hover:text-op-text transition-colors"
          >
            {tc("navCalendario")}
          </Link>
          <Link
            href="/comercial/mas"
            className="font-mono text-[11px] tracking-wider uppercase text-op-muted hover:text-op-text transition-colors"
          >
            {tc("navMas")}
          </Link>
        </nav>

        <div className="flex items-center gap-3 text-sm">
          {role === "platform_admin" && (
            <Link
              href="/admin"
              className="font-mono text-[10px] tracking-wider uppercase text-op-muted hover:text-op-text hidden sm:inline"
            >
              {"Admin"}
            </Link>
          )}
          <span className="hidden md:inline text-op-muted text-xs">
            {session.user.email}
          </span>
          <form action={signOutAction}>
            <button
              type="submit"
              className="text-terracotta hover:underline text-sm"
            >
              {t("signOut")}
            </button>
          </form>
        </div>
      </header>

      {/* Push opt-in — CRM-specific copy (reminders, not table alerts). */}
      <PushSetup copy={{
        body: tc("pushBannerBody"),
        denied: tc("pushBannerDenied"),
        error: tc("pushBannerError"),
        enable: tc("pushBannerEnable"),
        enabling: tc("pushBannerEnabling"),
      }} />

        {children}
      </main>

      {/* Bottom nav — mobile only (<lg) */}
      <ComercialBottomNav role={role ?? ""} />
    </div>
  );
}
