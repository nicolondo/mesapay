import Link from "next/link";
import { getTranslations } from "next-intl/server";
import { db } from "@/lib/db";
import { getActiveRestaurantId } from "@/lib/activeRestaurant";
import { POS_SCREEN_SHIPPED, defaultPrintTicket } from "@/lib/pos/posSettings";
import { CajaConfigClient } from "./CajaConfigClient";

export const dynamic = "force-dynamic";

/**
 * Configuración → Caja: el dueño enciende el POS de mostrador de su
 * comercio. Es la configuración del COMERCIO (no del admin de plataforma),
 * así que vive acá junto al resto de sus ajustes.
 */
export default async function CajaSettingsPage() {
  const t = await getTranslations("opPosCfg");
  const restaurantId = await getActiveRestaurantId();
  if (!restaurantId) return <div className="p-6">{t("noRestaurant")}</div>;

  const tenant = await db.restaurant.findUnique({
    where: { id: restaurantId },
    select: {
      serviceMode: true,
      posEnabled: true,
      posTipSuggested: true,
      posPrintTicket: true,
    },
  });
  if (!tenant) return <div className="p-6">{t("restaurantNotFound")}</div>;

  return (
    <div className="p-6 max-w-3xl mx-auto w-full">
      <Link
        href="/operator/settings"
        className="text-sm text-op-muted hover:underline"
      >
        {t("backToSettings")}
      </Link>
      <div className="font-display text-3xl mt-2 mb-1">{t("title")}</div>
      <p className="text-sm text-op-muted mb-6">{t("intro")}</p>

      <CajaConfigClient
        screenShipped={POS_SCREEN_SHIPPED}
        initialEnabled={tenant.posEnabled}
        initialTipSuggested={tenant.posTipSuggested}
        initialPrintTicket={tenant.posPrintTicket}
        printTicketDefault={defaultPrintTicket(tenant.serviceMode)}
        counterMode={tenant.serviceMode === "counter"}
      />
    </div>
  );
}
