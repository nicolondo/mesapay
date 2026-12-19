import { db } from "@/lib/db";
import { getCurrencyForCountry } from "@/lib/billing/countries";
import { operator } from "@/lib/rappi/api";
import { Inbox } from "./Inbox";

export default async function Page() {
  const tenant = await db.restaurant.findUniqueOrThrow({ where: { id: await operator() }, select: { country: true } });
  return <Inbox currency={await getCurrencyForCountry(tenant.country)} />;
}
