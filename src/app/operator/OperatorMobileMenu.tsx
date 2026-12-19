"use client";

import { useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useTranslations } from "next-intl";
import { useLockBodyScroll } from "@/lib/useLockBodyScroll";
import { RappiBadge } from "./rappi/live";
import { BoardDot, BOARD_BY_HREF, useAnyBoardAlert } from "./BoardDot";
import type { BoardActivity } from "./boardActivity";
import { useActiveNav } from "./useActiveNav";

type NavItem = { href: string; label: string };
/**
 * Entrada de nav: link directo o grupo con hijos (los módulos
 * administrativos ERP van agrupados — dropdown en desktop, sección
 * rotulada acá en el drawer).
 */
export type NavEntry = NavItem | { label: string; children: NavItem[] };

/**
 * Mobile-only hamburger drawer for the operator layout. Mirrors the
 * admin pattern: tiny button on the header that opens a right-side
 * drawer with every nav link + identity bits. The desktop top-nav
 * stays inline on md+; on smaller screens the inline nav + email +
 * Salir are hidden and replaced by this trigger.
 */
export function OperatorMobileMenu({
  tenantName,
  userEmail,
  isAdmin,
  items,
  boardActivity,
  signOutAction,
}: {
  tenantName: string;
  userEmail: string;
  // Platform admin gets an extra link back to /admin.
  isAdmin: boolean;
  items: NavEntry[];
  // Actividad por tablero para el punto rojo (Cocina / Bar / Salón).
  boardActivity?: BoardActivity;
  // Server-action form rendered by the layout (cannot define a server
  // action inside a client component, so the parent passes it as JSX).
  signOutAction: React.ReactNode;
}) {
  const t = useTranslations("operator");
  const [open, setOpen] = useState(false);
  const pathname = usePathname();
  // Ítem activo resuelto sobre TODA la nav (ruta + ?tab=), una sola vez.
  const { activeHref, locationKey } = useActiveNav(items);
  // ¿Algún tablero con novedad? (para el punto en el botón del menú, ya que
  // en móvil la nav de escritorio con los puntos por ítem está oculta).
  const anyBoardAlert = useAnyBoardAlert(boardActivity, pathname);

  // Close on navigation so the overlay doesn't linger — state adjust
  // during render (not an effect; react-hooks/set-state-in-effect).
  const [lastLocation, setLastLocation] = useState(locationKey);
  if (locationKey !== lastLocation) {
    setLastLocation(locationKey);
    setOpen(false);
  }

  // Bloquea el scroll de la página mientras el cajón está abierto. Antes era
  // `overflow: hidden` en el body, que iOS ignora al tocar: el dedo sobre el
  // menú movía la página de atrás (reporte del dueño en la PWA).
  useLockBodyScroll(open);

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        aria-label={t("openMenu")}
        className="md:hidden relative inline-flex items-center justify-center w-10 h-10 rounded-lg border border-op-border bg-op-surface text-op-text active:scale-95 transition-transform"
      >
        <svg
          width="20"
          height="20"
          viewBox="0 0 20 20"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.75"
          strokeLinecap="round"
        >
          <line x1="3" y1="6" x2="17" y2="6" />
          <line x1="3" y1="10" x2="17" y2="10" />
          <line x1="3" y1="14" x2="17" y2="14" />
        </svg>
        {anyBoardAlert && (
          <span
            className="absolute -top-1 -right-1 w-3 h-3 rounded-full bg-danger ring-2 ring-op-surface"
            aria-hidden
          />
        )}
      </button>

      {open && (
        <div
          className="md:hidden fixed inset-0 z-50 bg-black/40"
          onClick={() => setOpen(false)}
          role="dialog"
          aria-modal="true"
        >
          <div
            className="absolute top-0 right-0 bottom-0 w-[min(20rem,85vw)] bg-op-surface border-l border-op-border shadow-xl flex flex-col"
            onClick={(e) => e.stopPropagation()}
            style={{
              paddingTop: "env(safe-area-inset-top, 0px)",
              paddingRight: "env(safe-area-inset-right, 0px)",
              paddingBottom: "env(safe-area-inset-bottom, 0px)",
            }}
          >
            <div className="flex items-center justify-between px-5 py-4 border-b border-op-border">
              <div className="min-w-0">
                <div className="font-mono text-[9px] tracking-[0.18em] uppercase text-op-muted truncate">
                  {t("roleLabel", { name: tenantName })}
                </div>
                <div className="font-display text-lg tracking-[-0.015em]">
                  {"MESAPAY"}
                </div>
              </div>
              <button
                type="button"
                onClick={() => setOpen(false)}
                aria-label={t("closeMenu")}
                className="w-9 h-9 inline-flex items-center justify-center rounded-lg text-op-muted hover:text-op-text shrink-0"
              >
                <svg
                  width="20"
                  height="20"
                  viewBox="0 0 20 20"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.75"
                  strokeLinecap="round"
                >
                  <line x1="5" y1="5" x2="15" y2="15" />
                  <line x1="15" y1="5" x2="5" y2="15" />
                </svg>
              </button>
            </div>

            {/* flex-1 + min-h-0: la lista es la que scrollea DENTRO del cajón
                (con Negocio desplegado supera la pantalla; sin esto el cajón
                crecía, el pie tapaba «Cierre» y nada se podía desplazar).
                overscroll-contain: al llegar al tope el gesto no se encadena
                a la página de atrás. */}
            <nav className="flex flex-col p-3 gap-1 flex-1 min-h-0 overflow-y-auto overscroll-contain">
              {items.map((it) =>
                "children" in it ? (
                  <div key={it.label} className="my-1">
                    <div className="px-4 pb-1 font-mono text-[9px] tracking-[0.18em] uppercase text-op-muted">
                      {it.label}
                    </div>
                    <div className="flex flex-col gap-1">
                      {it.children.map((c) => (
                        <DrawerLink key={c.href} href={c.href} active={c.href === activeHref}>
                          {c.label}
                        </DrawerLink>
                      ))}
                    </div>
                  </div>
                ) : (
                  <DrawerLink
                    key={it.href}
                    href={it.href}
                    active={it.href === activeHref}
                    boardActivity={boardActivity}
                  >
                    {it.label}
                  </DrawerLink>
                ),
              )}
              {isAdmin && (
                <DrawerLink href="/admin" active={false}>
                  {t("platformAdminLink")}
                </DrawerLink>
              )}
            </nav>

            <div className="mt-auto border-t border-op-border p-5">
              <div className="text-[11px] text-op-muted mb-2">
                {t("loggedInAs")}
              </div>
              <div className="text-sm font-medium mb-4 break-all">
                {userEmail}
              </div>
              {signOutAction}
            </div>
          </div>
        </div>
      )}
    </>
  );
}

function DrawerLink({
  href,
  active,
  children,
  boardActivity,
}: {
  href: string;
  // Resuelto por el padre con `resolveActiveHref` sobre toda la nav (exacto,
  // prefijo más largo o pestaña) — un solo ítem encendido a la vez.
  active: boolean;
  children: React.ReactNode;
  boardActivity?: BoardActivity;
}) {
  const board = BOARD_BY_HREF[href];
  return (
    <Link
      href={href}
      prefetch={false}
      className={
        "px-4 h-11 inline-flex items-center gap-2 rounded-xl text-sm transition-colors " +
        (active
          ? "bg-ink text-bone"
          : "text-op-text hover:bg-op-bg")
      }
    >
      <span className="relative">
        {children}
        {href === "/operator/rappi" && <RappiBadge />}
        {board && boardActivity && (
          <BoardDot
            boardKey={board}
            path={href}
            activityMs={boardActivity[board]}
          />
        )}
      </span>
    </Link>
  );
}
