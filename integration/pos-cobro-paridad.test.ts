// PARIDAD DEL COBRO DE CAJA, contra PostgreSQL.
//
// El cobro de un tiquete de mostrador usa EL MISMO checkout que
// cualquier otra cuenta. Lo único que cambia son dos decisiones que se
// toman mirando la MESA de la orden —nunca la URL—:
//
//   · adónde vuelve el cajero al terminar (`staffCheckoutRoutes`), y
//   · quién decide el papel del tiquete (`posPrintTicket` frente al
//     interruptor general de facturas del comercio).
//
// Lo que se fija acá es que para TODO lo que no es caja —mesa de salón,
// mostrador clásico (mesa 0), recogida y factura manual— esas dos
// decisiones salen idénticas a `origin/main`, con filas de verdad y sus
// `kind` de verdad: una errata en la comparación del `kind` mandaría a
// medio comercio a una pantalla equivocada.
import { afterAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { db } from "../src/lib/db";
import { staffCheckoutRoutes } from "../src/lib/payments/staffCheckout";
import { isPosTableKind } from "../src/lib/pos/posPrepaid";
import { issueInvoiceOnPaid } from "../src/lib/invoiceOnPaid";
import { printAcceptedDianInvoice, enqueueInvoicePrint } from "../src/lib/print/invoiceQueue";
import { invoicePrintArgs } from "../src/lib/print/routing";
import { issueSimpleInvoice } from "../src/lib/simpleInvoice";
import { openPosTicketInTx } from "../src/lib/pos/posTicket";

const url = new URL(process.env.DATABASE_URL ?? "postgresql://localhost/invalid");
if (
  !["127.0.0.1", "localhost"].includes(url.hostname) ||
  !/^\/mesapay_.*(?:test|validation)$/.test(url.pathname)
) {
  throw new Error("Isolated local database required");
}

const tenants: string[] = [];

/** Un comercio con la caja encendida y una impresora de facturas lista. */
async function fixture(over: { posPrintTicket?: boolean | null } = {}) {
  const restaurant = await db.restaurant.create({
    data: {
      name: "Paridad cobro caja",
      slug: `pos-cobro-${randomUUID()}`,
      serviceMode: "table",
      posEnabled: true,
      posPrintTicket: over.posPrintTicket ?? null,
    },
  });
  tenants.push(restaurant.id);
  const agent = await db.printAgent.create({
    data: {
      restaurantId: restaurant.id,
      label: "Agente",
      tokenHash: randomUUID(),
      lastSeenAt: new Date(),
    },
  });
  const printer = await db.printer.create({
    data: {
      restaurantId: restaurant.id,
      agentId: agent.id,
      label: "Caja",
      host: "10.0.0.9",
      kind: "factura",
      active: true,
      paperWidthMm: 80,
    },
  });
  return { restaurant, printer };
}

/**
 * Las cuatro clases de cuenta que NO son caja. El mostrador clásico no
 * es un `kind` aparte: es una mesa `standard` con número 0, como la
 * crea el producto.
 */
const NO_POS = [
  { caso: "mesa de salón", kind: "standard", number: 7 },
  { caso: "mostrador clásico", kind: "standard", number: 0 },
  { caso: "recogida", kind: "pickup", number: -1 },
  { caso: "factura manual", kind: "manual", number: -100 },
] as const;

/** Un tiquete de caja de verdad: su fila oculta `kind = pos`. */
async function posTable(restaurantId: string) {
  const opened = await db.$transaction((tx) =>
    openPosTicketInTx(tx, { restaurantId, locale: "es" }),
  );
  if (!opened) throw new Error("la caja quedó apagada");
  const order = await db.order.findUniqueOrThrow({
    where: { id: opened.orderId },
    include: { table: true },
  });
  if (!order.table) throw new Error("tiquete sin fila oculta");
  return order.table;
}

async function plainTable(
  restaurantId: string,
  spec: (typeof NO_POS)[number],
) {
  return db.table.create({
    data: { restaurantId, number: spec.number, kind: spec.kind, qrToken: randomUUID() },
  });
}

async function paidOrder(
  f: Awaited<ReturnType<typeof fixture>>,
  tableId: string,
  cents = 280_000,
) {
  const order = await db.order.create({
    data: {
      restaurantId: f.restaurant.id,
      tableId,
      shortCode: randomUUID().slice(0, 8),
      status: "paid",
      subtotalCents: cents,
      totalCents: cents,
      paidAt: new Date(),
    },
  });
  await db.orderItem.create({
    data: { orderId: order.id, qty: 1, nameSnapshot: "Tinto", priceCentsSnapshot: cents },
  });
  await db.payment.create({
    data: { orderId: order.id, method: "cash", status: "approved", amountCents: cents, settledAt: new Date() },
  });
  return order;
}

afterAll(async () => {
  for (const id of tenants) {
    await db.printJob.deleteMany({ where: { restaurantId: id } });
    await db.payment.deleteMany({ where: { order: { restaurantId: id } } });
    await db.orderItem.deleteMany({ where: { order: { restaurantId: id } } });
    await db.simpleInvoice.deleteMany({ where: { restaurantId: id } });
    await db.order.deleteMany({ where: { restaurantId: id } });
    await db.table.deleteMany({ where: { restaurantId: id } });
    await db.printer.deleteMany({ where: { restaurantId: id } });
    await db.printAgent.deleteMany({ where: { restaurantId: id } });
    await db.menuItem.deleteMany({ where: { restaurantId: id } });
    await db.category.deleteMany({ where: { restaurantId: id } });
    await db.restaurant.delete({ where: { id } });
  }
  await db.$disconnect();
});

describe("adónde vuelve el que cobra, por tipo de cuenta", () => {
  const ROLES = ["operator", "platform_admin", "group_admin"] as const;

  it("mesa, mostrador clásico, recogida y factura manual: las rutas de main", async () => {
    const f = await fixture();
    for (const spec of NO_POS) {
      const table = await plainTable(f.restaurant.id, spec);
      const order = await db.order.create({
        data: {
          restaurantId: f.restaurant.id,
          tableId: table.id,
          shortCode: randomUUID().slice(0, 8),
          subtotalCents: 0,
          totalCents: 0,
        },
      });
      const row = await db.order.findUniqueOrThrow({
        where: { id: order.id },
        include: { table: true },
      });
      // Lo que calculan las tres puertas del cobro.
      expect(isPosTableKind(row.table?.kind)).toBe(false);
      for (const role of ROLES) {
        expect(
          staffCheckoutRoutes(role, {
            slug: f.restaurant.slug,
            orderId: order.id,
            fromPos: isPosTableKind(row.table?.kind),
          }),
        ).toEqual({
          checkoutHref: `/t/${f.restaurant.slug}/pay/${order.id}?op=1`,
          doneHref: `/t/${f.restaurant.slug}/pay/${order.id}/done?op=1`,
          homeHref: "/operator/tables",
          serveHref: "/operator/serve",
        });
      }
      // Y el mesero y el datáfono siguen en sus pantallas.
      expect(
        staffCheckoutRoutes("mesero", {
          slug: f.restaurant.slug,
          orderId: order.id,
          fromPos: isPosTableKind(row.table?.kind),
        }).homeHref,
      ).toBe("/mesero/mesas");
      expect(
        staffCheckoutRoutes("terminal", {
          slug: f.restaurant.slug,
          orderId: order.id,
          fromPos: isPosTableKind(row.table?.kind),
        }).homeHref,
      ).toBe("/terminal");
    }
  });

  it("un tiquete de caja vuelve A LA CAJA, y su pendiente también", async () => {
    const f = await fixture();
    const table = await posTable(f.restaurant.id);
    expect(table.kind).toBe("pos");
    const order = await db.order.findFirstOrThrow({
      where: { tableId: table.id },
      include: { table: true },
    });
    expect(isPosTableKind(order.table?.kind)).toBe(true);
    for (const role of ROLES) {
      const routes = staffCheckoutRoutes(role, {
        slug: f.restaurant.slug,
        orderId: order.id,
        fromPos: true,
      });
      expect(routes.homeHref).toBe(`/operator/caja?de=${order.id}`);
      expect(routes.serveHref).toBe(`/operator/caja?de=${order.id}`);
      // El checkout es el MISMO: no hay un segundo motor de cobro.
      expect(routes.checkoutHref).toBe(`/t/${f.restaurant.slug}/pay/${order.id}?op=1`);
    }
  });
});

describe("el papel del tiquete: quién decide, por tipo de cuenta", () => {
  it("una cuenta que NO es de caja imprime igual que en main", async () => {
    // Comercio con el tiquete de caja APAGADO: si la decisión se colara
    // a las demás cuentas, estas dejarían de imprimir.
    const f = await fixture({ posPrintTicket: false });
    for (const spec of NO_POS) {
      const table = await plainTable(f.restaurant.id, spec);
      const order = await paidOrder(f, table.id);
      const issued = await issueSimpleInvoice({ tenantId: f.restaurant.id, orderId: order.id });
      expect(issued.ok, spec.caso).toBe(true);
      const jobs = await db.printJob.findMany({ where: { orderId: order.id } });
      expect(jobs, spec.caso).toHaveLength(1);
      expect(jobs[0].printerId).toBe(f.printer.id);
    }
  });

  it("el tiquete de caja APAGADO no saca papel, aunque el comercio imprima", async () => {
    const f = await fixture({ posPrintTicket: false });
    const table = await posTable(f.restaurant.id);
    const order = await db.order.findFirstOrThrow({ where: { tableId: table.id } });
    await db.orderItem.create({
      data: { orderId: order.id, qty: 1, nameSnapshot: "Tinto", priceCentsSnapshot: 280_000 },
    });
    // Los importes ANTES del pago: la base tiene un `check` que impide
    // cobrar más de lo pendiente (`amount_exceeds_outstanding`).
    await db.order.update({
      where: { id: order.id },
      data: { subtotalCents: 280_000, totalCents: 280_000 },
    });
    await db.payment.create({
      data: { orderId: order.id, method: "cash", status: "approved", amountCents: 280_000, settledAt: new Date() },
    });
    await db.order.update({
      where: { id: order.id },
      data: { status: "paid", paidAt: new Date() },
    });
    const issued = await issueSimpleInvoice({ tenantId: f.restaurant.id, orderId: order.id });
    expect(issued.ok).toBe(true);
    expect(await db.printJob.count({ where: { orderId: order.id } })).toBe(0);
  });

  it("y ENCENDIDO saca papel aunque el comercio tenga la automática apagada", async () => {
    const f = await fixture({ posPrintTicket: true });
    await db.restaurant.update({
      where: { id: f.restaurant.id },
      data: { invoiceAutoPrint: false },
    });
    const table = await posTable(f.restaurant.id);
    const order = await db.order.findFirstOrThrow({ where: { tableId: table.id } });
    await db.orderItem.create({
      data: { orderId: order.id, qty: 1, nameSnapshot: "Tinto", priceCentsSnapshot: 280_000 },
    });
    // Los importes ANTES del pago: la base tiene un `check` que impide
    // cobrar más de lo pendiente (`amount_exceeds_outstanding`).
    await db.order.update({
      where: { id: order.id },
      data: { subtotalCents: 280_000, totalCents: 280_000 },
    });
    await db.payment.create({
      data: { orderId: order.id, method: "cash", status: "approved", amountCents: 280_000, settledAt: new Date() },
    });
    await db.order.update({
      where: { id: order.id },
      data: { status: "paid", paidAt: new Date() },
    });
    const issued = await issueSimpleInvoice({ tenantId: f.restaurant.id, orderId: order.id });
    expect(issued.ok).toBe(true);
    expect(await db.printJob.count({ where: { orderId: order.id } })).toBe(1);

    // Y una cuenta de MESA del mismo comercio sigue respetando al
    // comercio: con la automática apagada, no sale papel.
    const mesa = await plainTable(f.restaurant.id, NO_POS[0]);
    const otra = await paidOrder(f, mesa.id);
    expect((await issueSimpleInvoice({ tenantId: f.restaurant.id, orderId: otra.id })).ok).toBe(true);
    expect(await db.printJob.count({ where: { orderId: otra.id } })).toBe(0);
  });
});

describe.each([true, false])("emisión completa con papel POS %s e interruptor general inverso", (paper) => {
  it("emite sólo el documento que corresponde e imprime la factura electrónica al aceptarse", async () => {
    const f = await fixture({ posPrintTicket: paper });
    const tenantId = f.restaurant.id;
    await db.restaurant.update({
      where: { id: tenantId },
      data: { invoiceAutoPrint: !paper, dianResolutionTo: 100 },
    });
    const table = await posTable(tenantId);
    const issue = (orderId: string) => issueInvoiceOnPaid({ tenantId, orderId, emit: "none", deliverEmail: false });
    const jobs = (orderId: string) => db.printJob.count({ where: { orderId } });

    const receipt = await paidOrder(f, table.id);
    expect(await issue(receipt.id)).toMatchObject({ status: "skipped", reason: "not_requested" });
    expect(await db.simpleInvoice.count({ where: { orderId: receipt.id } })).toBe(0);
    expect(await db.dianDocument.count({ where: { orderId: receipt.id } })).toBe(0);
    expect(await jobs(receipt.id)).toBe(0);

    // El campo vacío es la solicitud expresa de un comprobante sin correo.
    await db.order.update({ where: { id: receipt.id }, data: { simpleInvoiceEmail: "" } });
    expect(await issue(receipt.id)).toMatchObject({ status: "issued" });
    expect(await db.simpleInvoice.count({ where: { orderId: receipt.id } })).toBe(1);
    expect(await jobs(receipt.id)).toBe(Number(paper));

    await db.restaurant.update({ where: { id: tenantId }, data: { enabledModules: ["einvoicing"] } });
    const electronic = await paidOrder(f, table.id);
    expect(await issue(electronic.id)).toMatchObject({ status: "issued" });
    const invoice = await db.simpleInvoice.findUniqueOrThrow({
      where: { orderId: electronic.id }, include: { order: { select: { locale: true } } },
    });
    expect(await db.dianDocument.count({ where: { orderId: electronic.id } })).toBe(1);
    expect(await jobs(electronic.id)).toBe(0);
    const accepted = { simpleInvoiceId: invoice.id, restaurantId: tenantId, cufe: "a".repeat(96), qrUrl: "https://example.test/qr" };
    await printAcceptedDianInvoice(accepted);
    await printAcceptedDianInvoice(accepted);
    expect(await jobs(electronic.id)).toBe(Number(paper));

    expect(await enqueueInvoicePrint({ ...invoicePrintArgs(invoice, invoice.order), reprint: true })).toBe(1);
    expect(await jobs(electronic.id)).toBe(Number(paper) + 1);
  });
});
