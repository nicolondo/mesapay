import { redirect } from "next/navigation";
import { after } from "next/server";
import { db } from "@/lib/db";
import { getLocale, getTranslations } from "next-intl/server";
import { auth, signOut } from "@/auth";
import { AdminShell } from "./AdminShell";
import { LocaleSwitcher } from "@/components/LocaleSwitcher";
import { Icon } from "@/components/ui/Icon";
import "./admin-workspace.css";
import { FullIntlProvider } from "@/i18n/IntlProviders";
import { hasPanelAccess } from "@/lib/whatsapp/panel/access";

/**
 * Área con sesión del equipo: todo lo que pinta este layout (menús, avisos,
 * banners y la página) recibe el catálogo completo de textos. Ver
 * src/i18n/clientMessages.ts.
 */
export default async function AdminLayout({ children }: { children: React.ReactNode }) {
  // Se llama como función (no como <AdminLayoutContent/>) para que redirect() y
  // notFound() sigan saliendo del propio layout, igual que antes.
  return <FullIntlProvider>{await AdminLayoutContent({ children })}</FullIntlProvider>;
}

async function AdminLayoutContent({
  children,
}: {
  children: React.ReactNode;
}) {
  const session = await auth();
  if (!session?.user) redirect("/signin?callbackUrl=/admin");
  if (session.user.role !== "platform_admin") redirect("/");
  // El cron no dispone de la cookie del destinatario. Guardar sólo cambios
  // del idioma resuelto en la sesión del propio administrador.
  const emailLocale = await getLocale();
  after(async () => {
    await db.user.updateMany({
      where: { id: session.user.id, role: "platform_admin", OR: [{ emailLocale: null }, { emailLocale: { not: emailLocale } }] },
      data: { emailLocale },
    }).catch(() => console.error("admin_email_locale_failed"));
  });
  const t = await getTranslations("opAdmin");
  const showWhatsapp = await hasPanelAccess(session.user.role, session.user.id);

  return (
    <AdminShell
      userEmail={session.user.email ?? ""}
      searchRecentScope={`admin:${session.user.id}`}
      showWhatsapp={showWhatsapp}
      localeSwitcher={<LocaleSwitcher />}
      signOut={
        <form action={async () => {
          "use server";
          await signOut({ redirectTo: "/" });
        }}>
          <button type="submit" className="mp-admin-signout" aria-label={t("signOutFull")}>
            <Icon name="logout" width="15" height="15" />{t("signOut")}
          </button>
        </form>
      }
    >
      {children}
    </AdminShell>
  );
}

export async function generateMetadata() {
  const t = await getTranslations("adminWorkspace");
  return { title: t("portalName"), robots: { index: false, follow: false } };
}
