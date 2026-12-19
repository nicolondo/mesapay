import { cache } from "react";
import { getActiveRestaurantId } from "@/lib/activeRestaurant";
import { db } from "@/lib/db";
import { hasRappi } from "@/lib/rappi/api";

const canReadRappi = cache(async () => {
  const id = await getActiveRestaurantId();
  return !!id && hasRappi(await db.restaurant.findUnique({ where: { id },
    select: { id: true, suspended: true, enabledModules: true },
  }));
});

export async function helpAccess(category?: string) {
  const enabled = (!category || category === "salon-y-pedidos") && await canReadRappi();
  return (slug: string) => slug !== "pedidos-de-rappi" || enabled;
}
