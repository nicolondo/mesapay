import { hasRappi } from "@/lib/rappi/api";
import { RappiProvider, RappiBanner, RappiBadge } from "./rappi/live";
import { redirect } from "next/navigation";
import { cookies } from "next/headers";
import Link from "next/link";
import { getTranslations, getLocale } from "next-intl/server";
import { auth, signOut } from "@/auth";
import { db } from "@/lib/db";
import { localeTag } from "@/lib/format";
import { type Locale } from "@/i18n/config";
import { IMPERSONATE_COOKIE, getActiveContext } from "@/lib/activeRestaurant";
import { billingHealthSelection, deriveMembershipStatus } from "@/lib/membership";
import { buildOperatorNav } from "@/lib/operatorNav";
import { OperatorMobileMenu, type NavEntry } from "./OperatorMobileMenu";
import { OperatorCockpit } from "./OperatorCockpit";
import { ScrollerNavigationReset } from "@/components/ScrollerNavigationReset";
import { NavDropdown } from "./NavDropdown";
import { BoardDot, BOARD_BY_HREF } from "./BoardDot";
import { computeBoardActivity, type BoardActivity } from "./boardActivity";
import { GroupSwitcher } from "./GroupSwitcher";
import { COLLECTOR_ROLES } from "@/lib/staffAccess";
import { TerminalHealthBanner } from "./TerminalHealthBanner";
import { BillRequestAlert } from "./BillRequestAlert";
import { LocaleSwitcher } from "@/components/LocaleSwitcher";
import { ImpersonationBar } from "@/components/ImpersonationBar";
import { MembershipBanner } from "@/components/MembershipBanner";
import { FullIntlProvider } from "@/i18n/IntlProviders";
import { Icon } from "@/components/ui/Icon";

/**
 * Área con sesión del equipo: todo lo que pinta este layout (menús, avisos,
 * banners y la página) recibe el catálogo completo de textos. Ver
 * src/i18n/clientMessages.ts.
 */
export default async function OperatorLayout({ children }: { children: React.ReactNode }) {
  // Se llama como función (no como <OperatorLayoutContent/>) para que redirect() y
  // notFound() sigan saliendo del propio layout, igual que antes.
  return <FullIntlProvider>{await OperatorLayoutContent({ children })}</FullIntlProvider>;
}

async function OperatorLayoutContent({
  children,
}: {
  children: React.ReactNode;
}) {
  const session = await auth();
  if (!session?.user) redirect("/signin?callbackUrl=/operator");
  const t = await getTranslations("operator");
  // group_admin entra acá cuando está impersonando un restaurante
  // de su grupo (validación de scope ya en getActiveContext).
  if (
    session.user.role !== "operator" &&
    session.user.role !== "platform_admin" &&
    session.user.role !== "group_admin"
  ) {
    redirect("/");
  }

  const ctx = await getActiveContext();
  const restaurantId = ctx?.restaurantId ?? null;
  const impersonating = ctx?.impersonating ?? false;
  const isGroupAdmin = session.user.role === "group_admin";
  const isPlatformAdmin = session.user.role === "platform_admin";

  // Platform admin without impersonation → /admin/restaurants para
  // elegir. Group admin sin impersonar → /group para elegir.
  if (isPlatformAdmin && !restaurantId) {
    redirect("/admin/restaurants");
  }
  if (isGroupAdmin && !restaurantId) {
    redirect("/group");
  }

  // Para el switcher del header — restaurantes hermanos del mismo
  // grupo. Sólo se carga cuando el usuario está impersonando desde
  // contexto de grupo (group_admin o platform_admin sobre un local
  // grupado).
  let siblingRestaurants: { id: string; name: string }[] = [];
  let groupId: string | null = null;
  if (impersonating && restaurantId) {
    const r = await db.restaurant.findUnique({
      where: { id: restaurantId },
      select: { groupId: true },
    });
    groupId = r?.groupId ?? null;
    if (groupId) {
      siblingRestaurants = await db.restaurant.findMany({
        where: { groupId, id: { not: restaurantId } },
        select: { id: true, name: true },
        orderBy: { name: "asc" },
      });
    }
  }

  const tenant = restaurantId
    ? await db.restaurant.findUnique({ where: { id: restaurantId }, include: { billingSubscription: billingHealthSelection } })
    : null;

  // Aviso "algo nuevo entró" por tablero (Cocina / Bar / Salón) para el punto
  // rojo de la nav. Se recalcula en cada render del layout; como LiveRefresh
  // refresca el layout en cada evento SSE, queda casi en vivo.
  const boardActivity: BoardActivity = restaurantId
    ? await computeBoardActivity(restaurantId, tenant?.hasBar ?? false)
    : { kitchen: 0, bar: 0, floor: 0 };

  const membership = tenant
    ? deriveMembershipStatus(tenant)
    : null;

  // Real operators hit the lock page when suspended.
  // Platform admins impersonating keep access so they can unblock the account.
  if (
    tenant?.suspended &&
    session.user.role === "operator" &&
    !impersonating
  ) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-op-bg p-6 text-op-text">
        <div className="max-w-md text-center space-y-4">
          <div className="font-display text-3xl">{t("suspendedTitle")}</div>
          <p className="text-sm text-op-muted">
            {t.rich("suspendedBody", {
              name: tenant.name,
              b: (chunks) => <strong>{chunks}</strong>,
            })}
          </p>
          <form
            action={async () => {
              "use server";
              await signOut({ redirectTo: "/" });
            }}
          >
            <button className="h-10 px-4 rounded-xl bg-ink text-bone text-sm font-medium">
              {t("signOutFull")}
            </button>
          </form>
        </div>
      </div>
    );
  }

  async function stopImpersonating() {
    "use server";
    const jar = await cookies();
    jar.delete(IMPERSONATE_COOKIE);
    // platform_admin vuelve al admin shell; group_admin vuelve a
    // su landing de grupo.
    const s = await auth();
    redirect(s?.user?.role === "group_admin" ? "/group" : "/admin/restaurants");
  }

  // Server action que el switcher del header usa para saltar a otro
  // restaurante del mismo grupo. Re-setea la cookie y refresca.
  async function switchToSibling(formData: FormData) {
    "use server";
    const targetId = String(formData.get("restaurantId") ?? "");
    if (!targetId) return;
    const s = await auth();
    if (!s?.user) return;
    // Sólo group_admin y platform_admin pueden cambiar de
    // restaurante via switcher.
    if (
      s.user.role !== "group_admin" &&
      s.user.role !== "platform_admin"
    ) {
      return;
    }
    // Si es group_admin, validar que el target sea de su grupo.
    if (s.user.role === "group_admin") {
      const target = await db.restaurant.findUnique({
        where: { id: targetId },
        select: { groupId: true },
      });
      if (!target || target.groupId !== s.user.groupId) return;
    }
    const jar = await cookies();
    jar.set(IMPERSONATE_COOKIE, targetId, {
      httpOnly: true,
      sameSite: "lax",
      path: "/",
      maxAge: 60 * 60 * 8,
    });
    redirect("/operator");
  }

  // ── Nav: fuente única para ambos shells (clásico + cockpit) ──────────────
  // El armado (módulos → grupos, orden, hrefs) vive en `@/lib/operatorNav`;
  // acá sólo se traducen las claves del namespace `operator`.
  const rappi = await hasRappi(tenant);
  const navItems: NavEntry[] = buildOperatorNav({
    rappi,
    enabledModules: tenant?.enabledModules,
    hasBar: tenant?.hasBar ?? false,
    counterMode: tenant?.serviceMode === "counter",
    reservationsEnabled: tenant?.reservationsEnabled ?? false,
    posEnabled: tenant?.posEnabled ?? false,
  }).map((entry) =>
    "children" in entry
      ? {
          label: t(entry.labelKey),
          children: entry.children.map((c) => ({ href: c.href, label: t(c.labelKey) })),
        }
      : { href: entry.href, label: t(entry.labelKey) },
  );
  const signOutDesktop = (
    <form
      action={async () => {
        "use server";
        await signOut({ redirectTo: "/" });
      }}
    >
      <button className="text-terracotta hover:underline">
        {t("signOut")}
      </button>
    </form>
  );
  const signOutMobile = (
    <form
      action={async () => {
        "use server";
        await signOut({ redirectTo: "/" });
      }}
    >
      <button
        type="submit"
        className="w-full h-11 rounded-full bg-ink text-bone text-sm font-medium"
      >
        {t("signOutFull")}
      </button>
    </form>
  );

  // «Cerrar sesión» del riel del cockpit (escritorio y cajón del celular):
  // botón con ícono, borde y fondo propios — `.mp-rail-signout` en
  // workspace.css. El de arriba (`signOutMobile`) queda para el shell clásico.
  const signOutRail = (
    <form
      className="mp-rail-signout-form"
      action={async () => {
        "use server";
        await signOut({ redirectTo: "/" });
      }}
    >
      <button type="submit" className="mp-rail-signout">
        <Icon name="logout" width="16" height="16" />
        <span>{t("signOutFull")}</span>
      </button>
    </form>
  );

  // Fecha de vencimiento localizada (para el banner "por vencer").
  const dueDateStr = tenant?.periodEndsAt
    ? new Date(tenant.periodEndsAt).toLocaleDateString(
        localeTag((await getLocale()) as Locale),
      )
    : null;

  // Aviso de pantalla completa "pidieron la cuenta". Va en el LAYOUT (no
  // en una página) para que el administrador se entere esté donde esté
  // dentro del panel. Sólo con el control de caja encendido — es la
  // contraparte de haberle quitado el cobro al mesero. group_admin
  // también lo ve: es dueño del local que está mirando.
  const billAlert =
    tenant?.adminOnlyCharge && tenant.slug ? (
      <BillRequestAlert tenantSlug={tenant.slug} />
    ) : null;

  // Banners (impersonación + membresía) — compartidos por ambos shells.
  const banners = (
    <>
      {rappi && <RappiBanner />}
      {tenant?.slug && COLLECTOR_ROLES.includes(session.user.role) && <TerminalHealthBanner key={tenant.slug} slug={tenant.slug} />}
      {impersonating && (
        <ImpersonationBar
          label={isGroupAdmin ? t("impGroup") : t("impImpersonating")}
          name={tenant?.name ?? t("loading")}
          exitLabel={isGroupAdmin ? t("impBackToGroup") : t("impStop")}
          exitAction={stopImpersonating}
        >
          {/* Sólo cuando hay hermanos: así la franja sabe que comparte la
              línea con un control y acomoda el nombre. */}
          {siblingRestaurants.length > 0 ? (
            <GroupSwitcher siblings={siblingRestaurants} action={switchToSibling} />
          ) : null}
        </ImpersonationBar>
      )}
      {membership === "vencido" && (
        /* Lleva a Configuración → Suscripción: ahí se activa el débito con
           tarjeta y, sin período vigente, se cobra en el momento. El texto
           "Pagar ahora" se queda a la vista también en el celular — es el
           llamado urgente de esta franja. */
        <MembershipBanner
          tone="danger"
          message={t.rich("membershipOverdue", { b: (chunks) => <strong>{chunks}</strong> })}
          actionLabel={t("membershipPayNow")}
          href="/operator/settings/suscripcion"
          keepActionVisible
        />
      )}
      {membership === "por_vencer" && (
        <MembershipBanner
          tone="warn"
          message={
            dueDateStr
              ? t("membershipDueSoonDate", { date: dueDateStr })
              : t("membershipDueSoon")
          }
          actionLabel={t("membershipViewPlan")}
          href="/operator/settings/suscripcion"
        />
      )}
    </>
  );

  // Shell "cockpit" = DEFAULT para todos. Escape: cookie mp_shell=classic
  // (vía ?to=classic) para volver al shell anterior si hiciera falta.
  const shellClassic =
    (await cookies()).get("mp_shell")?.value === "classic";
  const wrap = (node: React.ReactNode) => rappi && tenant
    ? <RappiProvider key={tenant.id} slug={tenant.slug} restaurantId={tenant.id}>{node}</RappiProvider> : node;
  if (!shellClassic) {
    return wrap(
      <>
      {billAlert}
      <OperatorCockpit
        navItems={navItems}
        boardActivity={boardActivity}
        roleLabel={t("roleLabel", { name: tenant?.name ?? t("noRestaurant") })}
        tenantName={tenant?.name ?? t("noRestaurant")}
        userEmail={session.user.email}
        searchRecentScope={
          restaurantId ? `${restaurantId}:${session.user.id}` : `user:${session.user.id}`
        }
        isAdmin={session.user.role === "platform_admin"}
        localeSwitcher={<LocaleSwitcher />}
        signOut={signOutRail}
        banners={banners}
      >
        {children}
      </OperatorCockpit>
      </>
    );
  }

  return wrap(
    <div className="op-app-shell flex flex-col bg-op-bg text-op-text overflow-hidden">
      {billAlert}
      <div data-behind-modal="" className="contents">{banners}</div>
          <header data-behind-modal="" className="print:hidden border-b border-op-border bg-op-surface shrink-0 z-10">
            <div className="flex items-center justify-between px-4 md:px-6 py-3 gap-3">
              <div className="flex items-center gap-4 md:gap-6 min-w-0">
                <div className="shrink-0 min-w-0">
                  <div className="font-mono text-[9px] tracking-[0.18em] uppercase text-op-muted truncate">
                    {t("roleLabel", { name: tenant?.name ?? t("noRestaurant") })}
                  </div>
                  <div className="font-display text-xl tracking-[-0.015em]">
                    {"MESAPAY"}
                  </div>
                </div>
                {/* Inline nav — desktop only. On mobile the hamburger
                    replaces it (overflow on 14 items is unusable). */}
                <nav className="hidden md:flex gap-1 flex-wrap">
                  {navItems.map((it) =>
                    "children" in it ? (
                      <NavDropdown
                        key={it.label}
                        label={it.label}
                        items={it.children}
                      />
                    ) : (
                      <NavLink
                        key={it.href}
                        href={it.href}
                        boardActivity={boardActivity}
                      >
                        {it.label}
                      </NavLink>
                    ),
                  )}
                </nav>
              </div>
              {/* Cluster derecho: links (desktop), selector de idioma y el
                  menú (hamburguesa) juntos. Agrupados para que el switcher
                  quede pegado al menú y no flotando al centro en móvil. */}
              <div className="flex items-center gap-3 shrink-0">
                <div className="hidden md:flex items-center gap-3 text-sm">
                  {session.user.role === "platform_admin" && (
                    <Link
                      href="/admin"
                      prefetch={false}
                      className="font-mono text-[10px] tracking-wider uppercase text-terracotta hover:underline"
                    >
                      {t("adminLink")}
                    </Link>
                  )}
                  <span className="text-op-muted">{session.user.email}</span>
                  {signOutDesktop}
                </div>
                <LocaleSwitcher className="shrink-0" />
                <OperatorMobileMenu
                  tenantName={tenant?.name ?? t("noRestaurant")}
                  userEmail={session.user.email}
                  isAdmin={session.user.role === "platform_admin"}
                  items={navItems}
                  boardActivity={boardActivity}
                  signOutAction={signOutMobile}
                />
              </div>
            </div>
          </header>
      {/* Único scroller del panel. El header (arriba, fuera de este main)
          queda siempre visible. overflow-y-auto + flex-1 = patrón app-shell. */}
      <ScrollerNavigationReset scrollerId="operator-content" />
      <main id="operator-content" className="relative flex flex-1 flex-col overflow-y-auto">{children}</main>
    </div>
  );
}

function NavLink({
  href,
  children,
  boardActivity,
}: {
  href: string;
  children: React.ReactNode;
  boardActivity?: BoardActivity;
}) {
  const board = BOARD_BY_HREF[href];
  return (
    <Link
      href={href}
      prefetch={false}
      className="px-3 h-8 inline-flex items-center rounded-lg text-sm text-op-muted hover:text-op-text hover:bg-op-bg"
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
