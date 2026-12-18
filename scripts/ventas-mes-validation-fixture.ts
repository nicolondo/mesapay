/** Fixture aislado para E2E de análisis de ventas (mes actual vs mes anterior). */
import bcrypt from "bcryptjs";
import { PrismaClient } from "@prisma/client";
import { randomUUID } from "node:crypto";

const db = new PrismaClient();
const slug = `ventas-mes-${randomUUID().slice(0, 8)}`;
const email = `${slug}@example.test`;
const password = `Fixture-${randomUUID().slice(0, 8)}!`;

async function paidOrder(restaurantId: string, tableId: string, menuItemId: string, paidAt: Date, totalCents: number) {
  const order = await db.order.create({
    data: {
      restaurantId,
      tableId,
      shortCode: randomUUID(),
      status: "paid",
      orderType: "dineIn",
      diners: 2,
      createdAt: new Date(paidAt.getTime() - 2 * 3600_000),
      paidAt,
      subtotalCents: totalCents,
      taxCents: 0,
      tipCents: 0,
      discountCents: 0,
      totalCents,
    },
  });
  const round = await db.round.create({
    data: { orderId: order.id, seq: 1, status: "served", placedAt: new Date(paidAt.getTime() - 90 * 60_000) },
  });
  await db.orderItem.create({
    data: {
      orderId: order.id,
      roundId: round.id,
      menuItemId,
      nameSnapshot: "Plato fixture",
      priceCentsSnapshot: totalCents,
      qty: 1,
    },
  });
  await db.payment.create({
    data: { orderId: order.id, method: "cash", status: "approved", amountCents: totalCents, settledAt: paidAt, createdAt: paidAt },
  });
}

async function main() {
  const restaurant = await db.restaurant.create({
    data: {
      slug,
      name: "Ventas mes actual E2E",
      country: "CO",
      enabledPaymentMethods: ["cash"],
      serviceMode: "table",
    },
  });
  await db.user.create({
    data: {
      restaurantId: restaurant.id,
      email,
      role: "operator",
      passwordHash: await bcrypt.hash(password, 10),
    },
  });
  const table = await db.table.create({ data: { restaurantId: restaurant.id, number: 1, qrToken: randomUUID() } });
  const category = await db.category.create({ data: { restaurantId: restaurant.id, slug: "fixture", label: "Fixture" } });
  const menuItem = await db.menuItem.create({
    data: {
      restaurantId: restaurant.id,
      categoryId: category.id,
      name: "Plato fixture",
      priceCents: 1_000_000,
      available: true,
    },
  });
  await paidOrder(restaurant.id, table.id, menuItem.id, new Date("2025-12-10T15:00:00-05:00"), 1_200_000);
  await paidOrder(restaurant.id, table.id, menuItem.id, new Date("2025-12-16T20:00:00-05:00"), 800_000);
  await paidOrder(restaurant.id, table.id, menuItem.id, new Date("2025-11-20T18:00:00-05:00"), 2_000_000);
  console.log(JSON.stringify({ email, password, restaurantId: restaurant.id, slug }));
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => db.$disconnect());