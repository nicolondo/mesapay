import { notFound, redirect } from "next/navigation";
import { db } from "@/lib/db";
import { getDiner } from "@/lib/dinerSession";
import { dinerAuthDestination, dinerMenuReturn } from "@/lib/dinerMenuReturn";
import { DinerSignup } from "./DinerSignup";

export const dynamic = "force-dynamic";

/**
 * Alta de cuenta del comensal EN ESTE COMERCIO.
 *
 * El restaurante sale del slug de la URL — la cuenta que se crea es de él.
 * Que la misma persona tenga que registrarse otra vez en el restaurante de
 * al lado es la consecuencia asumida de la decisión de producto: cada
 * comercio con su propia base de comensales.
 */
export default async function TenantDinerSignupPage({
  params,
  searchParams,
}: {
  searchParams: Promise<{ from?: string | string[]; callbackUrl?: string | string[] }>;
  params: Promise<{ slug: string }>;
}) {
  const { slug } = await params;
  const tenant = await db.restaurant.findUnique({
    where: { slug },
    select: { id: true, name: true },
  });
  if (!tenant) return notFound();

  const diner = await getDiner(tenant.id);
  const { from, callbackUrl } = await searchParams;
  const rawFrom = typeof from === "string" ? from : null;
  const rawCallback = typeof callbackUrl === "string" ? callbackUrl : null;
  // Desde la carta vuelve a la carta (con su mesa); desde «Mi cuenta», a «Mi cuenta».
  const returnTo = dinerAuthDestination(slug, { from: rawFrom, callbackUrl: rawCallback });
  if (diner) redirect(returnTo);

  const menu = dinerMenuReturn(slug, rawFrom);
  return (
    <DinerSignup
      slug={slug}
      restaurantName={tenant.name}
      menu={menu}
      returnTo={returnTo}
      callbackUrl={rawCallback}
    />
  );
}
