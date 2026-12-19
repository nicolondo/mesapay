import { db } from "@/lib/db";
import { getCurrencyForCountry } from "@/lib/billing/countries";
import { rappiOperator } from "./access";
import { Inbox } from "./Inbox";

export default async function Page() {
  const tenant = await db.restaurant.findUniqueOrThrow({ where: { id: await rappiOperator() }, select: { country: true } });
  return <Inbox currency={await getCurrencyForCountry(tenant.country)} />;
}
