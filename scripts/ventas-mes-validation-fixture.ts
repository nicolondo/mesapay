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
  const bebidas = await db.category.create({ data: { restaurantId: restaurant.id, slug: "bebidas", label: "Bebidas" } });
  const subJugos = await db.category.create({
    data: { restaurantId: restaurant.id, slug: "sub-jugos", label: "Sub jugos", parentId: bebidas.id },
  });
  await db.category.create({ data: { restaurantId: restaurant.id, slug: "postres", label: "Postres" } });
  const menuItem = await db.menuItem.create({
    data: {
      restaurantId: restaurant.id,
      categoryId: category.id,
      name: "Plato fixture",
      priceCents: 1_000_000,
      available: true,
    },
  });
  const productDefs: [string, string, string][] = [
    ["Producto Alfa", "producto-alfa", category.id],
    ["Producto Medio", "producto-medio", category.id],
    ["Producto Zeta", "producto-zeta", category.id],
    ["Producto Último", "producto-ultimo", category.id],
  ];
  const productIds: string[] = [];
  for (const [name, slugPart, categoryId] of productDefs) {
    const item = await db.menuItem.create({
      data: { restaurantId: restaurant.id, categoryId, name, priceCents: 500_000, available: true },
    });
    productIds.push(item.id);
  }
  await paidOrder(restaurant.id, table.id, menuItem.id, new Date("2025-12-10T15:00:00-05:00"), 1_200_000);
  await paidOrder(restaurant.id, table.id, menuItem.id, new Date("2025-12-16T20:00:00-05:00"), 800_000);
  await paidOrder(restaurant.id, table.id, menuItem.id, new Date("2025-11-20T18:00:00-05:00"), 2_000_000);
  await paidOrder(restaurant.id, table.id, productIds[2]!, new Date("2025-12-12T14:00:00-05:00"), 500_000);
  await paidOrder(restaurant.id, table.id, productIds[3]!, new Date("2025-12-12T15:00:00-05:00"), 500_000);
  await paidOrder(restaurant.id, table.id, productIds[0]!, new Date("2025-12-11T12:00:00-05:00"), 500_000);
  const jugosItem = await db.menuItem.create({
    data: { restaurantId: restaurant.id, categoryId: subJugos.id, name: "Jugo fixture", priceCents: 300_000, available: true },
  });
  await paidOrder(restaurant.id, table.id, jugosItem.id, new Date("2025-12-13T11:00:00-05:00"), 300_000);
  console.log(JSON.stringify({ email, password, restaurantId: restaurant.id, slug }));
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => db.$disconnect());