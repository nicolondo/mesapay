import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  session: null as null | { user: { id: string; role: string; restaurantId?: string } },
  activeId: "r1", tenant: vi.fn(), order: vi.fn(), invoiceRequest: vi.fn(), customers: vi.fn(), sync: vi.fn(),
  claims: vi.fn(), terminalAvailable: true, invoiceView: vi.fn(), review: vi.fn(),
  auditFindFirst: vi.fn(), customerFindFirst: vi.fn(),
  devices: [{ id: "kd-1", label: "Caja" }] as Array<{ id: string; label: string }>,
}));
vi.mock("@/auth", () => ({ auth: async () => m.session }));
vi.mock("@/lib/activeRestaurant", () => ({ getActiveContext: async () => m.session ? { restaurantId: m.activeId, session: m.session } : null }));
vi.mock("@/lib/db", () => ({ db: {
  restaurant: { findUnique: m.tenant }, order: { findUnique: m.order },
  invoiceRequest: { findFirst: m.invoiceRequest }, billingCustomer: { count: m.customers, findFirst: m.customerFindFirst },
  auditEvent: { findFirst: m.auditFindFirst },
  financialOperation: { findMany: m.claims },
} }));
vi.mock("@/lib/payments/terminalAvailability", () => ({
  kushkiTerminalAvailability: async () =>
    m.terminalAvailable ? { available: true, devices: m.devices } : { available: false, reason: "no_device" },
}));
vi.mock("@/lib/orderTotals", () => ({ syncOrderSubtotalFromLiveItems: m.sync }));
vi.mock("@/lib/platformConfig", () => ({ getRestaurantKushkiMode: async () => "mock" }));
vi.mock("@/lib/billing/countries", () => ({ getCurrencyForCountry: async () => "COP" }));
vi.mock("@/lib/customerCredit", () => ({ loadCustomerCreditSummary: vi.fn() }));
vi.mock("next-intl/server", () => ({ getTranslations: async () => (key: string) => key }));
vi.mock("next/navigation", () => ({ notFound: () => { throw new Error("not_found"); } }));
vi.mock("./PayClient", () => ({ PayClient: () => null }));
vi.mock("@/lib/orders/invoicedOrder", () => ({ loadOrderInvoiceView: m.invoiceView }));
vi.mock("@/lib/orderReview", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/orderReview")>()),
  loadOrderReview: m.review,
}));
import { PayFlow } from "./PayFlow";

const approved = { id: "cash-part", method: "cash", status: "approved", amountCents: 3300, tipCents: 300 };
const pending = { id: "card-part", method: "external_terminal", status: "pending", amountCents: 8580, tipCents: 780, cashTenderCents: null, createdAt: new Date() };
beforeEach(() => {
  vi.clearAllMocks();
  m.session = { user: { id: "u1", role: "operator", restaurantId: "r1" } }; m.activeId = "r1";
  m.tenant.mockResolvedValue({ id: "r1", slug: "sample", country: "CO", serviceMode: "table", enabledModules: [], compEnabled: false });
  m.order.mockResolvedValue({
    id: "o1", restaurantId: "r1", shortCode: "TEST", subtotalCents: 10000, taxCents: 1900, discountCents: 1000, discountPct: 10,
    status: "paying", table: { id: "t1", number: 1, kind: "table" }, items: [], payments: [approved, pending], simpleInvoiceEmail: null,
  });
  m.invoiceRequest.mockResolvedValue(null); m.customers.mockResolvedValue(0);
  m.claims.mockResolvedValue([]); m.terminalAvailable = true; m.devices = [{ id: "kd-1", label: "Caja" }];
  m.invoiceView.mockResolvedValue(null);
  m.review.mockResolvedValue(null);
  m.auditFindFirst.mockResolvedValue(null);
  m.customerFindFirst.mockResolvedValue(null);
});
const flow = (op = "1") => PayFlow({ slug: "sample", orderId: "o1", op });

describe("shared checkout staff scope", () => {
  it.each(["operator", "platform_admin", "group_admin", "mesero", "terminal"])("allows %s acting on this restaurant and preserves tax in the balance", async (role) => {
    m.session = { user: { id: "u1", role, restaurantId: "r1" } };
    const page = await flow();
    expect(page.props).toMatchObject({
      operatorMode: true, subtotalCents: 10900, paidCents: 3300, paidTipCents: 300,
      approvedPayments: [{ id: "cash-part", method: "cash", amountCents: 3300, tipCents: 300 }],
      pendingPayments: [{ id: "card-part" }],
    });
    // Los datáfonos son del comercio: el staff recibe la lista para elegir,
    // sin depender de a quién estuviera "asignado".
    expect(page.props.terminalDevices).toEqual([{ id: "kd-1", label: "Caja" }]);
  });

  it("does not expose staff data to another restaurant's operator visiting with a guest QR", async () => {
    m.activeId = "other"; m.session = { user: { id: "other-user", role: "operator", restaurantId: "other" } };
    const page = await flow();
    expect(page.props).toMatchObject({ operatorMode: false, approvedPayments: [], pendingPayments: [], customerStepEnabled: false, creditEnabled: false });
    expect(m.customers).not.toHaveBeenCalled();
    expect(page.props.terminalDevices).toEqual([]);
  });

  it.each([null, "kitchen", "bar"])("does not turn op=1 into collector UI for %s", async (role) => {
    m.session = role ? { user: { id: "u1", role, restaurantId: "r1" } } : null;
    expect((await flow()).props).toMatchObject({ operatorMode: false, approvedPayments: [], pendingPayments: [] });
  });

  it("el datáfono cobra pero sólo cobra: sin cortesías, anular, cliente, crédito, bonos ni factura previa", async () => {
    m.session = { user: { id: "u-pos", role: "terminal", restaurantId: "r1" } };
    m.tenant.mockResolvedValue({
      id: "r1", slug: "sample", country: "CO", serviceMode: "table",
      // Todo lo que el comercio podría tener prendido: igual no se le ofrece.
      enabledModules: ["vouchers"], compEnabled: true, compAllowedRoles: ["operator", "mesero", "terminal"],
    });
    m.customers.mockResolvedValue(5);
    const page = await flow();
    expect(page.props).toMatchObject({
      operatorMode: true,
      compEnabled: false,
      compAdminRequired: false,
      canAnnulInvoice: false,
      customerStepEnabled: false,
      creditEnabled: false,
      vouchersEnabled: false,
      preInvoiceEnabled: false,
      canConfigurePrinters: false,
      printSameTab: true,
      terminalMode: true,
      canResolveTerminal: false,
      staffHomeHref: "/terminal",
      staffServeHref: "/terminal",
      doneHref: "/t/sample/pay/o1/done?op=1",
    });
    // Ni se consulta: el datáfono no asocia clientes ni cobra a crédito.
    expect(m.customers).not.toHaveBeenCalled();
  });

  it("el mesero y el administrador conservan lo suyo", async () => {
    m.session = { user: { id: "u2", role: "mesero", restaurantId: "r1" } };
    expect((await flow()).props).toMatchObject({
      canAnnulInvoice: false, preInvoiceEnabled: true, printSameTab: true, canConfigurePrinters: false,
      staffHomeHref: "/mesero/mesas", staffServeHref: "/mesero/salon", doneHref: "/mesero/cobrar/o1/done",
    });
    m.session = { user: { id: "u1", role: "operator", restaurantId: "r1" } };
    expect((await flow()).props).toMatchObject({
      canAnnulInvoice: true, preInvoiceEnabled: true, printSameTab: false, canConfigurePrinters: true,
      staffHomeHref: "/operator/tables", staffServeHref: "/operator/serve", doneHref: "/t/sample/pay/o1/done?op=1",
    });
  });

  it("keeps an authenticated operator in the diner flow without the explicit staff flag", async () => {
    expect((await flow("0")).props).toMatchObject({ operatorMode: false, approvedPayments: [], pendingPayments: [] });
    expect(m.customers).not.toHaveBeenCalled();
  });
});

describe("datáfono Kushki en el cobro del staff", () => {
  const smart = { id: "smart", method: "kushki_card_terminal", status: "pending", amountCents: 8580, tipCents: 780, cashTenderCents: null, providerRef: null, reconciliationRequired: false, createdAt: new Date() };
  const withSmart = () => m.order.mockResolvedValue({
    id: "o1", restaurantId: "r1", shortCode: "TEST", subtotalCents: 10000, taxCents: 0, discountCents: 0, discountPct: null,
    status: "paying", table: { id: "t1", number: 1, kind: "table" }, items: [], payments: [smart], simpleInvoiceEmail: null,
  });

  it("sin enviar al equipo: la pantalla la recibe como solicitud (replaceable) y sin pushedAt", async () => {
    withSmart();
    const page = await flow();
    expect(page.props.pendingPayments).toEqual([expect.objectContaining({ id: "smart", replaceable: true, pushedAt: null })]);
  });

  it("ya enviado (reclamo terminal:<id>): en vuelo, con la hora del envío para la cuenta regresiva", async () => {
    withSmart();
    const pushedAt = new Date("2026-10-31T18:30:00Z");
    m.claims.mockResolvedValue([{ paymentId: "smart", createdAt: pushedAt }]);
    const page = await flow();
    expect(page.props.pendingPayments).toEqual([
      expect.objectContaining({ id: "smart", replaceable: false, pushedAt: pushedAt.toISOString() }),
    ]);
  });

  it.each([
    ["operator", true],
    ["platform_admin", true],
    ["group_admin", true],
    ["mesero", false],
    ["terminal", false],
  ])("«Resolver cobro» para %s: %s", async (role, expected) => {
    m.session = { user: { id: "u1", role, restaurantId: "r1" } };
    expect((await flow()).props.canResolveTerminal).toBe(expected);
  });

  it("el botón del datáfono Kushki sólo sale si el comercio puede empujar el cobro", async () => {
    expect((await flow()).props.kushkiTerminalAvailable).toBe(true);
    m.terminalAvailable = false;
    expect((await flow()).props.kushkiTerminalAvailable).toBe(false);
  });
});

describe("a qué datáfono va el cobro del staff", () => {
  it("con varios datáfonos disponibles, el staff recibe todos (para elegir), no el primero", async () => {
    m.devices = [{ id: "kd-caja", label: "Caja" }, { id: "kd-terraza", label: "Terraza" }];
    expect((await flow()).props.terminalDevices).toEqual(m.devices);
  });

  it("el comensal no elige datáfono: su solicitud queda en Salón", async () => {
    expect((await flow("0")).props.terminalDevices).toEqual([]);
  });

  it("si el datáfono no está disponible, no hay lista (y el botón no sale)", async () => {
    m.terminalAvailable = false;
    expect((await flow()).props).toMatchObject({ terminalDevices: [], kushkiTerminalAvailable: false });
  });
});

describe("factura manual pagada por link", () => {
  const manual = () => m.order.mockResolvedValue({
    id: "o1", restaurantId: "r1", shortCode: "TEST", subtotalCents: 100000, taxCents: 8000, discountCents: 0, discountPct: null,
    status: "open", table: { id: "tm", number: -100, kind: "manual" }, items: [], payments: [], simpleInvoiceEmail: null,
  });

  it("quien llega sin sesión de staff es un pagador remoto: modo link, sin propina sugerida", async () => {
    manual(); m.session = null;
    const page = await flow(undefined);
    expect(page.props).toMatchObject({ operatorMode: false, payLinkMode: true, initialTipPct: 0, subtotalCents: 108000 });
    // La etiqueta del encabezado es la de factura manual, no "Mesa -100".
    expect(page.props.locationLabel).toBe("manualInvoice");
  });

  it("el staff cobrando la misma factura manual en caja sigue en modo operador", async () => {
    manual();
    const page = await flow();
    expect(page.props).toMatchObject({ operatorMode: true, payLinkMode: false });
    expect(page.props.initialTipPct).toBeNull();
  });

  it("una mesa real nunca entra en modo link", async () => {
    m.session = null;
    const page = await flow(undefined);
    expect(page.props).toMatchObject({ operatorMode: false, payLinkMode: false });
  });
});

describe("factura emitida antes de cobrar", () => {
  const view = {
    invoiceId: "inv-1", documentNumber: "FESM-42", issuedBeforePayment: true,
    dianState: "accepted", dianLastError: null, annulled: false,
  };

  it("el cobro recibe la factura ya emitida (no vuelve a preguntar) y sólo el administrador puede anularla", async () => {
    m.invoiceView.mockResolvedValue(view);
    const page = await flow();
    expect(page.props).toMatchObject({ preInvoice: view, canAnnulInvoice: true });
    m.session = { user: { id: "u2", role: "mesero", restaurantId: "r1" } };
    expect((await flow()).props).toMatchObject({ preInvoice: view, canAnnulInvoice: false });
  });

  it("una cuenta ya pagada no la trae: su factura es la de siempre", async () => {
    m.invoiceView.mockResolvedValue(view);
    m.order.mockResolvedValue({ ...(await m.order()), status: "paid" });
    const page = await flow();
    expect(page.props.preInvoice).toBeNull();
    expect(m.invoiceView).not.toHaveBeenCalled();
  });
});

describe("base de la propina (sobre el valor antes de impuestos)", () => {
  const item = (over: Record<string, unknown>) => ({
    id: "i", nameSnapshot: "Plato", qty: 1, priceCentsSnapshot: 10_800_000, guestName: null,
    taxKind: null, taxPct: null, cancelledAt: null, ...over,
  });

  it("el cobro recibe la cuenta y su parte sin impuesto con el reparto de la factura (INC 8 % → $108.000 / $100.000)", async () => {
    m.tenant.mockResolvedValue({
      id: "r1", slug: "sample", country: "CO", serviceMode: "table", enabledModules: [], compEnabled: false,
      salesTaxKind: "inc", salesTaxPct: 8,
    });
    m.order.mockResolvedValue({
      ...(await m.order()), subtotalCents: 10_800_000, taxCents: 0, discountCents: 0, discountPct: null,
      items: [item({})], payments: [],
    });
    const page = await flow();
    expect(page.props.tipBase).toEqual({ chargeableCents: 10_800_000, preTaxCents: 10_000_000 });
    expect(page.props.subtotalCents).toBe(page.props.tipBase.chargeableCents);
  });

  it("con línea libre con IVA encima y descuento del cliente, lo cobrable coincide con el subtotal del cobro", async () => {
    m.tenant.mockResolvedValue({
      id: "r1", slug: "sample", country: "CO", serviceMode: "table", enabledModules: [], compEnabled: false,
      salesTaxKind: "inc", salesTaxPct: 8,
    });
    m.order.mockResolvedValue({
      ...(await m.order()),
      // $108.000 de carta + $100.000 de servicio (+ IVA $19.000), 10 % de descuento sobre $208.000.
      subtotalCents: 20_800_000, taxCents: 1_900_000, discountCents: 2_080_000, discountPct: 10,
      items: [item({}), item({ id: "s", nameSnapshot: "Servicio", priceCentsSnapshot: 10_000_000, taxKind: "iva", taxPct: 19 })],
      payments: [],
    });
    const page = await flow();
    expect(page.props.subtotalCents).toBe(20_620_000);
    expect(page.props.tipBase.chargeableCents).toBe(page.props.subtotalCents);
    expect(page.props.tipBase.preTaxCents).toBeLessThan(page.props.tipBase.chargeableCents);
  });

  it("comercio sin impuesto: base = lo cobrable", async () => {
    m.tenant.mockResolvedValue({
      id: "r1", slug: "sample", country: "CO", serviceMode: "table", enabledModules: [], compEnabled: false,
      salesTaxKind: "none", salesTaxPct: 0,
    });
    m.order.mockResolvedValue({ ...(await m.order()), subtotalCents: 10_800_000, taxCents: 0, discountCents: 0, items: [item({})], payments: [] });
    expect((await flow()).props.tipBase).toEqual({ chargeableCents: 10_800_000, preTaxCents: 10_800_000 });
  });
});

describe("descuento del cliente y aviso «Revisar» en el cobro del staff", () => {
  const review = { flags: ["stale_customer_discount"], customerName: "Cliente Demo", discountPct: 20, discountAppliedAt: "2026-11-18T18:20:00.000Z", openedAt: "2026-11-18T18:00:00.000Z" };

  it("el staff recibe el origen del descuento y el aviso; el comensal nada de eso", async () => {
    m.order.mockResolvedValue({
      id: "o1", restaurantId: "r1", shortCode: "TEST", subtotalCents: 10000, taxCents: 0, discountCents: 2000, discountPct: 20,
      discountBillingCustomerId: "cust-1", discountBillingCustomer: { customerName: "Cliente Demo" }, diner: null,
      status: "served", table: { id: "t1", number: 1, kind: "standard" }, items: [], payments: [], simpleInvoiceEmail: null,
    });
    m.review.mockResolvedValue(review);
    const staff = await flow();
    expect(staff.props).toMatchObject({ discountOrigin: { kind: "customer", name: "Cliente Demo" }, review, revertedCustomerName: null });
    m.session = null;
    const diner = await flow("0");
    expect(diner.props).toMatchObject({ discountOrigin: null, review: null, revertedCustomerName: null });
  });

  it("al volver de un cobro rechazado avisa qué descuento de cliente se deshizo", async () => {
    m.order.mockResolvedValue({
      id: "o1", restaurantId: "r1", shortCode: "TEST", subtotalCents: 10000, taxCents: 0, discountCents: 0, discountPct: null,
      discountBillingCustomerId: null, discountBillingCustomer: null, diner: null,
      status: "served", table: { id: "t1", number: 1, kind: "standard" }, items: [], payments: [], simpleInvoiceEmail: null,
    });
    m.auditFindFirst.mockResolvedValue({ diff: { reason: "charge_failed", billingCustomerId: "cust-1" } });
    m.customerFindFirst.mockResolvedValue({ customerName: "Cliente Demo" });
    const page = await PayFlow({ slug: "sample", orderId: "o1", op: "1", declined: "1" });
    expect(page.props.revertedCustomerName).toBe("Cliente Demo");
    expect(m.auditFindFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ kind: "order.customer_discount_reverted", targetId: "o1", restaurantId: "r1" }),
    }));
    // Sin el rechazo en la URL no se consulta nada.
    m.auditFindFirst.mockClear();
    expect((await flow()).props.revertedCustomerName).toBeNull();
    expect(m.auditFindFirst).not.toHaveBeenCalled();
  });
});

/**
 * LA VUELTA DEL QUE COBRA, POR TIPO DE CUENTA.
 *
 * `fromPos` lo decide el SERVIDOR mirando la mesa de la orden, que esta
 * pantalla ya carga: nunca la URL. Para todo lo que no es caja —mesa de
 * salón, mostrador clásico, recogida, factura manual— las cuatro rutas
 * tienen que salir idénticas a `origin/main`, por rol.
 */
describe("adónde vuelve el que cobra, según la mesa de la cuenta", () => {
  const conMesa = (kind: string) => {
    m.order.mockResolvedValue({
      id: "o1", restaurantId: "r1", shortCode: "TEST", subtotalCents: 10000, taxCents: 1900,
      discountCents: 1000, discountPct: 10, status: "paying",
      table: { id: "t1", number: 1, kind }, items: [], payments: [approved, pending],
      simpleInvoiceEmail: null,
    });
  };

  // `standard` cubre la mesa de salón y el mostrador clásico (que es una
  // mesa `standard` con número 0, no un tipo aparte).
  it.each(["standard", "pickup", "manual"])(
    "una cuenta de mesa %s mantiene las pantallas del panel",
    async (kind) => {
      conMesa(kind);
      for (const role of ["operator", "platform_admin", "group_admin"]) {
        m.session = { user: { id: "u1", role, restaurantId: "r1" } };
        expect((await flow()).props).toMatchObject({
          staffHomeHref: "/operator/tables",
          staffServeHref: "/operator/serve",
          doneHref: "/t/sample/pay/o1/done?op=1",
        });
      }
      // Y el mesero y el datáfono siguen en lo suyo.
      m.session = { user: { id: "u2", role: "mesero", restaurantId: "r1" } };
      expect((await flow()).props).toMatchObject({
        staffHomeHref: "/mesero/mesas", staffServeHref: "/mesero/salon",
      });
      m.session = { user: { id: "u3", role: "terminal", restaurantId: "r1" } };
      expect((await flow()).props).toMatchObject({
        staffHomeHref: "/terminal", staffServeHref: "/terminal",
      });
    },
  );

  it.each(["operator", "platform_admin", "group_admin"])(
    "un TIQUETE DE CAJA manda a %s de vuelta a la caja, y su pendiente también",
    async (role) => {
      conMesa("pos");
      m.session = { user: { id: "u1", role, restaurantId: "r1" } };
      expect((await flow()).props).toMatchObject({
        staffHomeHref: "/operator/caja?de=o1",
        // La solicitud pendiente se espera EN LA CAJA: una ronda de caja
        // sin cobrar no aparece en Salón.
        staffServeHref: "/operator/caja?de=o1",
        // Y el cobro es el mismo: no hay un segundo motor.
        doneHref: "/t/sample/pay/o1/done?op=1",
      });
    },
  );
});
