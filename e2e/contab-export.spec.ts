// Contabilidad y reportes contables: «Exportar» en Excel y PDF desde cada
// pestaña y cada reporte, con datos realistas (decenas de miles y millones,
// tildes, un mes con suficientes asientos para varias páginas y una cuenta
// con saldo negativo), y ningún «CSV» a la vista.
//
//   PLAYWRIGHT_BASE_URL=http://127.0.0.1:<puerto> DATABASE_URL=<base local
//   mesapay_*_test|validation> npx playwright test e2e/contab-export.spec.ts
//
// Sin app y base locales aisladas, se salta. Los archivos descargados y las
// capturas van a CONTAB_EXPORT_DIR (o a la carpeta de resultados).
import { test, expect, type Locator, type Page, type TestInfo } from "@playwright/test";
import { PrismaClient, type LedgerAccountNature, type LedgerAccountType } from "@prisma/client";
import bcrypt from "bcryptjs";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import ExcelJS from "exceljs";
import { extractText, getDocumentProxy } from "unpdf";

/** Texto con pinta de clave sin traducir («opErp.algo», «accountingExport.x»). */
const keyLike = (text: string) => [...new Set(text.match(/\b(?:op[A-Z]\w*|accountingExport|landing|common)\.[A-Za-z_]\w*/g) ?? [])];

/** Todo el texto de un archivo descargado (celdas de todas las hojas, o el PDF). */
async function fileText(bytes: Buffer, format: "xlsx" | "pdf"): Promise<{ text: string; sheets: number }> {
  if (format === "pdf") {
    const { text } = await extractText(await getDocumentProxy(new Uint8Array(bytes)), { mergePages: true });
    return { text: text.replace(/\s+/g, " "), sheets: 0 };
  }
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(bytes as unknown as ArrayBuffer);
  const text = wb.worksheets.flatMap((ws) => [ws.name, ...ws.getSheetValues().flat().map((v) => (v == null ? "" : String(v)))]).join(" ");
  return { text, sheets: wb.worksheets.length };
}

const application = new URL(process.env.PLAYWRIGHT_BASE_URL ?? "http://localhost:3300");
const database = new URL(process.env.DATABASE_URL ?? "postgresql://localhost/invalid");
test.skip(
  !["localhost", "127.0.0.1"].includes(application.hostname) ||
    !["localhost", "127.0.0.1"].includes(database.hostname) ||
    !/^\/mesapay_.*(?:test|validation)$/.test(database.pathname),
  "Requiere app y base locales aisladas",
);
test.setTimeout(600_000);
test.use({ actionTimeout: 30_000, navigationTimeout: 120_000 });

const es = JSON.parse(readFileSync("messages/es.json", "utf8")) as Record<string, Record<string, string>>;
const X = es.accountingExport!;
const MONTH = "2026-11";
const FROM = "2026-11-01";
const TO = "2026-11-30";
const ENTRIES = 150; // varias páginas de PDF en el libro diario y los comprobantes

const db = new PrismaClient();
const tenants: string[] = [];

function outDir(info: TestInfo, sub: string) {
  const base = process.env.CONTAB_EXPORT_DIR ?? info.outputPath();
  const dir = path.join(base, sub);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** Comercio «Casa Teresita» con un mes de operación contable realista. */
async function seed() {
  const token = randomUUID();
  const restaurant = await db.restaurant.create({
    data: {
      name: "Casa Teresita",
      legalName: "Casa Teresita S.A.S.",
      taxId: "900.373.076-4",
      slug: `contab-export-${token}`,
      country: "CO",
      enabledModules: ["accounting", "purchasing", "inventory"],
      businessDayCutoffHour: 0,
      kitchenPrintEnabled: false,
      barPrintEnabled: false,
      invoiceAutoPrint: false,
    },
  });
  tenants.push(restaurant.id);
  const restaurantId = restaurant.id;
  const password = `Export-${token}`;
  const user = await db.user.create({
    data: {
      restaurantId,
      role: "operator",
      name: "Contadora QA",
      email: `contab-export-${token}@example.test`,
      passwordHash: await bcrypt.hash(password, 4),
    },
  });

  // Cuentas que usan los asientos (el resto del PUC lo completa la app).
  const account = async (code: string, name: string, type: LedgerAccountType, nature: LedgerAccountNature, parentCode: string) =>
    (
      await db.ledgerAccount.create({
        data: { restaurantId, code, name, type, nature, level: 6, parentCode, postable: true, active: true },
      })
    ).id;
  const caja = await account("110505", "Caja general", "activo", "debito", "1105");
  const bancos = await account("111005", "Bancos — cuenta corriente Bancolombia", "activo", "debito", "1110");
  const ventas = await account("413505", "Restaurantes y comidas típicas", "ingreso", "credito", "4135");
  // Auxiliar imputable (la 240805 del PUC es agrupadora: no recibe movimientos).
  const iva = (
    await db.ledgerAccount.create({
      data: { restaurantId, code: "24080501", name: "IVA generado 19%", type: "pasivo", nature: "credito", level: 8, parentCode: "240805", postable: true, active: true },
    })
  ).id;
  const proveedores = await account("220505", "Proveedores nacionales", "pasivo", "credito", "2205");
  const servicios = await account("513525", "Acueducto, energía y gas", "gasto", "debito", "5135");
  const arriendo = await account("512010", "Arrendamiento del local", "gasto", "debito", "5120");
  const costo = await account("613505", "Costo de alimentos y bebidas", "costo", "debito", "6135");

  // 150 asientos del mes: ventas diarias, compras, servicios y pagos desde
  // el banco. El banco paga más de lo que recibe → saldo NEGATIVO (sobregiro).
  type Line = [string, string, number, number];
  for (let i = 0; i < ENTRIES; i++) {
    const day = 1 + (i % 30);
    const kind = i % 5;
    const base = 85_000 + (i % 9) * 137_500; // decenas de miles a millones (×100 en centavos abajo)
    let lines: Line[];
    let memo: string;
    let source = "manual";
    let third: string | null = null;
    if (kind === 0 || kind === 1) {
      const net = base * 100;
      const tax = Math.round(net * 0.08);
      lines = [
        [caja, "110505", net + tax, 0],
        [ventas, "413505", 0, net],
        [iva, "24080501", 0, tax],
      ];
      memo = `Ventas del día ${day} — salón y domicilios`;
      source = "sale";
    } else if (kind === 2) {
      const amount = (base * 3 + 1_250_000) * 100;
      lines = [
        [costo, "613505", amount, 0],
        [proveedores, "220505", 0, amount],
      ];
      memo = `Compra de víveres — Lácteos del Valle, factura ${1000 + i}`;
      source = "purchase";
      third = "Lácteos del Valle S.A.S.";
    } else if (kind === 3) {
      const amount = (base + 45_900) * 100;
      lines = [
        [servicios, "513525", amount, 0],
        [bancos, "111005", 0, amount],
      ];
      memo = `Servicios públicos — Empresas Públicas de Medellín (${day} nov)`;
      source = "expense";
      third = "Empresas Públicas de Medellín E.S.P.";
    } else {
      const amount = (base * 2 + 3_850_000) * 100;
      lines = [
        [arriendo, "512010", amount, 0],
        [bancos, "111005", 0, amount],
      ];
      memo = `Arriendo y administración — Inmobiliaria Ñapanga nº ${i + 1}`;
      third = "Inmobiliaria Ñapanga Ltda.";
    }
    await db.journalEntry.create({
      data: {
        restaurantId,
        date: new Date(Date.UTC(2026, 10, day, 12)),
        voucherNumber: i % 11 === 0 ? null : i + 1,
        source,
        memo,
        thirdPartyName: third,
        thirdPartyTaxId: third ? "900123456-7" : null,
        status: "posted",
        lines: {
          create: lines.map(([accountId, accountCode, debitCents, creditCents]) => ({ accountId, accountCode, debitCents, creditCents })),
        },
      },
    });
  }

  // Gastos del mes: proveedores con tildes, IVA y retención, algunos sin pagar (cartera por pagar).
  const sup = async (name: string, taxId: string) => (await db.supplier.create({ data: { restaurantId, name, taxId } })).id;
  const optica = await sup("Óptica del Norte S.A.S.", "901234567");
  const epm = await sup("Empresas Públicas de Medellín E.S.P.", "890904996");
  const lacteos = await sup("Lácteos del Valle S.A.S.", "900123456");
  const suppliers = [optica, epm, lacteos, null];
  const cats = ["Arriendo del local", "Energía eléctrica", "Mantenimiento de campana extractora", "Útiles de aseo y cafetería", "Publicidad en redes sociales", "Gas natural"];
  for (let i = 0; i < 48; i++) {
    const pesos = [3_850_000, 45_900, 1_275_300, 12_500, 245_900, 98_300][i % 6]! + i * 1_000;
    const net = pesos * 100;
    const ivaCents = i % 3 === 0 ? Math.round(net * 0.19) : 0;
    const rete = i % 4 === 0 ? Math.round(net * 0.025) : 0;
    const payable = net + ivaCents - rete;
    await db.expense.create({
      data: {
        restaurantId,
        number: i + 1,
        recurring: false,
        date: new Date(Date.UTC(2026, 10, 1 + (i % 28), 17)), // mediodía de Bogotá, como el formulario
        category: cats[i % 6]!,
        description: i % 2 ? "Factura electrónica recibida" : null,
        supplierId: suppliers[i % 4],
        amountCents: net + ivaCents,
        baseCents: net,
        ivaPct: ivaCents ? 19 : 0,
        ivaCents,
        retefuenteCents: rete,
        payableCents: payable,
        paidCents: i % 5 === 0 ? 0 : payable,
        dueAt: new Date(Date.UTC(2026, 11, 1 + (i % 28), 15)),
        documentType: i % 3 === 0 ? "invoice" : "none",
        documentNumber: i % 3 === 0 ? `FE-${4500 + i}` : null,
      },
    });
  }

  // Notas crédito de proveedores del mes (acuerdo comercial y devolución), en los bordes del mes,
  // a mediodía de Bogotá como las guarda `noonBogota`.
  await db.supplierCreditNote.createMany({
    data: [
      { restaurantId, supplierId: lacteos, number: "NC-1801", date: new Date("2026-11-01T17:00:00Z"), kind: "agreement", agreement: "Rapel anual 2026", ivaCents: 190_000_00, totalCents: 1_190_000_00 },
      { restaurantId, supplierId: optica, number: "NC-1802", date: new Date("2026-11-30T17:00:00Z"), kind: "return", ivaCents: 38_000_00, totalCents: 238_000_00 },
    ],
  });

  // Compras recibidas (libro de compras) con IVA y retenciones.
  const harina = await db.ingredient.create({ data: { restaurantId, name: "Harina de trigo", measureKind: "mass" } });
  for (let i = 0; i < 6; i++) {
    const order = await db.purchaseOrder.create({
      data: {
        restaurantId,
        supplierId: i % 2 ? lacteos : optica,
        number: i + 1,
        status: "received",
        sentAt: new Date(Date.UTC(2026, 10, 2 + i * 4, 14)),
        receivedAt: new Date(Date.UTC(2026, 10, 3 + i * 4, 14)),
        supplierInvoiceNumber: `FV-${880 + i}`,
        invoiceDueAt: new Date(Date.UTC(2026, 11, 3 + i * 4, 14)),
        retefuenteCents: 2_500_00 * (i + 1),
      },
    });
    const cost = (1_250_000 + i * 487_300) * 100;
    await db.purchaseOrderItem.create({
      data: { purchaseOrderId: order.id, ingredientId: harina.id, qtyOrderedBase: 25_000, expectedCostCents: cost, receivedCostCents: cost, receivedQtyBase: 25_000, taxPct: 19 },
    });
  }

  // Ventas pagadas del mes por categoría (libro de ventas y PYG por categoría).
  const table = await db.table.create({ data: { restaurantId, number: 7, qrToken: `export-${token}` } });
  const menu = [
    ["bebidas", "Bebidas y jugos naturales", 18_500],
    ["fuertes", "Platos fuertes", 42_000],
    ["especiales", "Órdenes especiales", 64_900],
    ["postres", "Postres de la casa", 15_800],
  ] as const;
  let n = 0;
  for (const [slug, label, price] of menu) {
    const category = await db.category.create({ data: { restaurantId, slug, label, sortOrder: 1 } });
    const item = await db.menuItem.create({ data: { restaurantId, categoryId: category.id, name: label, priceCents: price * 100, sortOrder: 1 } });
    for (let k = 0; k < 5; k++) {
      const qty = 3 + k * 2;
      const order = await db.order.create({
        data: {
          restaurantId,
          tableId: table.id,
          shortCode: `EXP-${slug}-${k}-${token.slice(0, 6)}`,
          // Abierta para registrar el pago (la base no admite pagos sobre una cuenta ya pagada).
          status: "placed",
          subtotalCents: price * 100 * qty,
          tipCents: Math.round(price * 10 * qty),
          totalCents: price * 100 * qty + Math.round(price * 10 * qty),
        },
      });
      await db.orderItem.create({ data: { orderId: order.id, menuItemId: item.id, qty, nameSnapshot: label, priceCentsSnapshot: price * 100 } });
      await db.payment.create({
        data: { orderId: order.id, method: k % 2 ? "cash" : "kushki_card_terminal", status: "approved", amountCents: price * 100 * qty + Math.round(price * 10 * qty), tipCents: Math.round(price * 10 * qty) },
      });
      // 22:00 UTC = 5 p. m. en Bogotá; el último día, 03:30 UTC del día siguiente (10:30 p. m. del anterior en Bogotá).
      const paidAt = k === 4 && slug === "postres" ? new Date(Date.UTC(2026, 10, 23, 3, 30)) : new Date(Date.UTC(2026, 10, 3 + n, 22));
      n++;
      await db.order.update({ where: { id: order.id }, data: { status: "paid", paidAt } });
    }
  }

  // Presupuesto, bancos, activos y diferidos.
  const cocina = await db.costCenter.create({ data: { restaurantId, name: "Cocina caliente" } });
  await db.budget.createMany({
    data: [
      { restaurantId, year: 2026, month: 11, accountCode: "512010", monthlyCents: 9_500_000_00 },
      { restaurantId, year: 2026, month: 11, accountCode: "513525", monthlyCents: 1_800_000_00, costCenterId: cocina.id },
      { restaurantId, year: 2026, month: 11, accountCode: "613505", monthlyCents: 45_000_000_00 },
    ],
  });
  await db.bankStatementLine.createMany({
    data: [
      { restaurantId, date: new Date("2026-11-05T00:00:00Z"), description: "Transferencia de Óptica del Norte", amountCents: 1_450_000_00, status: "pending", importBatch: "qa" },
      { restaurantId, date: new Date("2026-11-07T00:00:00Z"), description: "Pago de nómina quincenal", amountCents: -13_820_500_00, status: "pending", importBatch: "qa" },
      { restaurantId, date: new Date("2026-11-07T00:00:00Z"), description: "Comisión bancaria y 4×1000", amountCents: -12_900_00, status: "pending", importBatch: "qa" },
      { restaurantId, date: new Date("2026-11-09T00:00:00Z"), description: "Abono datáfono Kushki", amountCents: 8_845_300_00, status: "pending", importBatch: "qa" },
    ],
  });
  const asset = (name: string, code: string, pesos: number, months: number, date: string) => ({
    restaurantId, name, code, purchaseDate: new Date(date), purchaseCents: pesos * 100, salvageCents: 0,
    usefulLifeMonths: months, assetAccountCode: "152405", depreciationAccountCode: "159205", expenseAccountCode: "516005", active: true,
  });
  await db.fixedAsset.createMany({
    data: [
      asset("Horno de convección Rational", "AF-001", 48_500_000, 120, "2025-01-15"),
      asset("Nevera industrial de 4 puertas", "AF-002", 9_850_000, 96, "2025-06-01"),
      asset("Datáfono y caja registradora", "AF-003", 1_250_000, 36, "2026-02-01"),
    ],
  });
  const deferred = (name: string, kind: "expense" | "income", pesos: number, months: number, start: string) => ({
    restaurantId, name, kind, totalCents: pesos * 100, startDate: new Date(`${start}T12:00:00Z`), months,
    sourceAccountCode: "110505", deferralAccountCode: kind === "expense" ? "170505" : "270505",
    targetAccountCode: kind === "expense" ? "513525" : "413505",
  });
  await db.deferredItem.createMany({
    data: [
      deferred("Póliza todo riesgo anual", "expense", 4_800_000, 12, "2026-01-01"),
      deferred("Anticipo evento de diciembre", "income", 12_350_000, 3, "2026-09-01"),
      deferred("Licencia de software contable", "expense", 1_200_000, 24, "2026-03-01"),
    ],
  });
  return { email: user.email!, password };
}

async function login(page: Page, email: string, password: string) {
  await page.route(/^https?:\/\//, (route) =>
    ["localhost", "127.0.0.1"].includes(new URL(route.request().url()).hostname) ? route.fallback() : route.abort(),
  );
  await page.context().addCookies([{ name: "MESAPAY_LOCALE", value: "es", domain: application.hostname, path: "/" }]);
  const ip = `127.22.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}`;
  await page.setExtraHTTPHeaders({ "x-real-ip": ip });
  const csrf = await (await page.request.get("/api/auth/csrf")).json();
  const res = await page.request.post("/api/auth/callback/credentials", {
    headers: { "x-real-ip": ip, "X-Auth-Return-Redirect": "1" },
    form: { csrfToken: csrf.csrfToken, email, password, callbackUrl: `${application.origin}/operator/contabilidad` },
  });
  expect(res.ok()).toBe(true);
}

/** Ningún «CSV» en el texto visible de la página. */
async function expectNoCsv(page: Page) {
  const visible = await page.locator("body").innerText();
  expect(visible, "texto visible").not.toMatch(/\bCSV\b/i);
}

/**
 * Abre «Exportar» (el `nth` de la página), captura el menú abierto y baja
 * Excel y PDF; comprueba que cada archivo es lo que dice ser.
 */
async function exportBoth(page: Page, info: TestInfo, name: string, nth = 0) {
  const toggle = page.getByRole("button", { name: X.export!, exact: true }).nth(nth);
  await expect(toggle).toBeVisible();
  await toggle.scrollIntoViewIfNeeded();
  const box = await toggle.boundingBox();
  expect(box!.height).toBeGreaterThanOrEqual(43); // táctil
  await toggle.click();
  const menu = page.getByRole("menu", { name: X.menuLabel! });
  await expect(menu).toBeVisible();
  // El menú cabe en la pantalla (no se sale por un borde).
  const mb = (await menu.boundingBox())!;
  const vw = page.viewportSize()!.width;
  expect(mb.x).toBeGreaterThanOrEqual(0);
  expect(mb.x + mb.width).toBeLessThanOrEqual(vw + 1);
  const viewport = info.project.name === "desktop" ? "1280x800" : "390x844";
  await page.screenshot({ path: path.join(outDir(info, "screens"), `${name}-${viewport}.png`), animations: "disabled" });
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();

  if (info.project.name !== "desktop") {
    // En el celular basta con comprobar que el menú baja un formato.
    await toggle.click();
    const [download] = await Promise.all([page.waitForEvent("download"), page.getByRole("menuitem", { name: X.pdf! }).click()]);
    expect(download.suggestedFilename()).toMatch(/^[a-z0-9-]+\.pdf$/);
    return;
  }
  for (const [format, label, magic] of [
    ["xlsx", X.excel!, "PK"],
    ["pdf", X.pdf!, "%PDF"],
  ] as const) {
    await toggle.click();
    const [download] = await Promise.all([page.waitForEvent("download"), page.getByRole("menuitem", { name: label }).click()]);
    const file = download.suggestedFilename();
    expect(file).toMatch(new RegExp(`^[a-z0-9-]+-casa-teresita\\.${format}$`));
    const target = path.join(outDir(info, "files"), `${name}--${file}`);
    await download.saveAs(target);
    const bytes = readFileSync(target);
    expect(bytes.subarray(0, magic.length).toString()).toBe(magic);
    // Ninguna clave sin traducir dentro del archivo (I1), con el catálogo real del servidor.
    const { text } = await fileText(bytes, format);
    expect(keyLike(text), `${name}.${format}`).toEqual([]);
    // Sin error del propio control (el anunciador de rutas de Next también es role=alert).
    await expect(toggle.locator("xpath=..").getByRole("alert")).toHaveCount(0);
  }
}

type Stop = { name: string; url: string; ready: (page: Page) => Locator; count?: number };

const STOPS: Stop[] = [
  { name: "01-gastos", url: "/operator/contabilidad?tab=expenses&fechas=todas&sort=total&dir=desc", ready: (p) => p.locator("#gastos-lista").filter({ visible: true }).first() },
  { name: "02-pyg", url: `/operator/contabilidad?tab=pnl&month=${MONTH}`, ready: (p) => p.getByText(es.opErp!.pnlOperatingProfit!).filter({ visible: true }).first() },
  { name: "03-libros-ventas", url: `/operator/contabilidad?tab=books&month=${MONTH}`, ready: (p) => p.getByText(es.opErp!.repDownloadExcel!), count: 2 },
  { name: "04-plan-de-cuentas", url: "/operator/contabilidad?tab=chart", ready: (p) => p.locator('text=Caja general >> visible=true').first() },
  { name: "05-diario", url: `/operator/contabilidad?tab=diario&month=${MONTH}`, ready: (p) => p.locator('text=Restaurantes y comidas típicas >> visible=true').first() },
  { name: "06-estados", url: `/operator/contabilidad?tab=estados&month=${MONTH}`, ready: (p) => p.getByText(es.opErp!.stTrial!).filter({ visible: true }).first() },
  { name: "07-bancos", url: "/operator/contabilidad?tab=bancos", ready: (p) => p.locator('text=Pago de nómina quincenal >> visible=true').first() },
  { name: "08-activos", url: "/operator/contabilidad?tab=activos", ready: (p) => p.locator('text=Horno de convección Rational >> visible=true').first() },
  { name: "09-presupuesto", url: `/operator/contabilidad?tab=presupuesto&month=${MONTH}`, ready: (p) => p.locator('text=Cocina caliente >> visible=true').first() },
  { name: "10-diferidos", url: "/operator/contabilidad/diferidos", ready: (p) => p.locator('text=Póliza todo riesgo anual >> visible=true').first() },
  { name: "11-comprobantes", url: `/operator/contabilidad/comprobantes?desde=${FROM}&hasta=${TO}`, ready: (p) => p.locator('text=/Ventas del día/ >> visible=true').first() },
  { name: "12-libro-diario", url: `/operator/reportes/libro-diario?desde=${FROM}&hasta=${TO}`, ready: (p) => p.locator('text=Caja general >> visible=true').first() },
  { name: "13-libro-mayor", url: `/operator/reportes/libro-mayor?desde=${FROM}&hasta=${TO}`, ready: (p) => p.locator('text=Caja general >> visible=true').first() },
  { name: "14-balance-prueba", url: `/operator/reportes/balance-prueba?desde=${FROM}&hasta=${TO}`, ready: (p) => p.locator("main").getByText(/\$\s?[\d.,]+/).filter({ visible: true }).first() },
  { name: "15-estado-resultado", url: `/operator/reportes/estado-resultado?desde=${FROM}&hasta=${TO}`, ready: (p) => p.locator("main").getByText(/\$/).filter({ visible: true }).first() },
  { name: "16-estado-situacion", url: `/operator/reportes/estado-situacion?corte=${TO}`, ready: (p) => p.locator("main").getByText(/\$/).filter({ visible: true }).first() },
  { name: "17-impuestos", url: `/operator/reportes/impuestos?desde=${FROM}&hasta=${TO}`, ready: (p) => p.locator("main").getByText(/\$/).filter({ visible: true }).first() },
  { name: "18-cartera", url: `/operator/reportes/cartera?hasta=${TO}`, ready: (p) => p.locator('text=Óptica del Norte S.A.S. >> visible=true').first() },
  { name: "19-proveedores", url: "/operator/reportes/proveedores", ready: (p) => p.locator('text=Lácteos del Valle S.A.S. >> visible=true').first() },
  { name: "20-notas-credito-proveedores", url: `/operator/reportes/notas-credito-proveedores?desde=${FROM}&hasta=${TO}`, ready: (p) => p.locator("main") },
];

test.afterAll(async () => {
  if (tenants.length) {
    await db.journalEntry.deleteMany({ where: { restaurantId: { in: tenants } } });
    await db.platformEvent.deleteMany({ where: { restaurantId: { in: tenants } } });
    await db.purchaseOrder.deleteMany({ where: { restaurantId: { in: tenants } } });
    await db.restaurant.deleteMany({ where: { id: { in: tenants } } });
  }
  tenants.splice(0);
  await db.$disconnect();
});

test("Exportar en Excel y PDF desde cada pestaña y reporte, sin CSV a la vista", async ({ page }, info) => {
  const desktop = info.project.name === "desktop";
  await page.setViewportSize(desktop ? { width: 1280, height: 800 } : { width: 390, height: 844 });
  const { email, password } = await seed();
  await login(page, email, password);
  for (const stop of STOPS) {
    await test.step(stop.name, async () => {
      await page.goto(stop.url);
      await expect(stop.ready(page)).toBeVisible();
      await page.waitForLoadState("networkidle").catch(() => undefined);
      await expectNoCsv(page);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), "sin desborde horizontal").toBe(true);
      for (let i = 0; i < (stop.count ?? 1); i++) {
        await exportBoth(page, info, i ? `${stop.name}-gastos` : stop.name, i);
      }
    });
  }
  // Los libros de compras (el otro lado del conmutador de Libros).
  await test.step("03b-libros-compras", async () => {
    await page.goto(`/operator/contabilidad?tab=books&month=${MONTH}`);
    await page.getByRole("tab", { name: es.opErp!.bookPurchases! }).click();
    await expect(page.getByText(/OC-0001/).first()).toBeVisible();
    await exportBoth(page, info, "03b-libros-compras");
  });
});

/** Las 22 exportaciones, por su URL (las mismas que arma cada pantalla). */
const EXPORT_URLS: [string, string][] = [
  ["01-gastos", "/api/operator/accounting/export?book=expenses&month=2026-11"],
  ["02-pyg", "/api/operator/accounting/export?book=pnl&month=2026-11"],
  ["03-libros-ventas", "/api/operator/accounting/export?book=sales&month=2026-11"],
  ["03b-libros-compras", "/api/operator/accounting/export?book=purchases&month=2026-11"],
  ["04-plan-de-cuentas", "/api/operator/accounting/chart/export?q=zzz-sin-coincidencias"],
  ["05-11-comprobantes", "/api/operator/accounting/entries/export?desde=2026-11-01&hasta=2026-11-30"],
  ["06-estados", "/api/operator/accounting/statements/export?month=2026-11"],
  ["07-bancos", "/api/operator/accounting/bank/export"],
  ["08-activos", "/api/operator/accounting/activos/export"],
  ["09-presupuesto", "/api/operator/accounting/presupuesto/export?month=2026-11"],
  ["10-diferidos", "/api/operator/accounting/deferred/export"],
  ["12-libro-diario", "/api/operator/reports/daily-book?desde=2026-11-01&hasta=2026-11-30"],
  ["13-libro-mayor", "/api/operator/reports/general-ledger?desde=2026-11-01&hasta=2026-11-30"],
  ["14-balance-prueba", "/api/operator/reports/trial-balance?desde=2026-11-01&hasta=2026-11-30"],
  ["15-estado-resultado", "/api/operator/reports/income-statement?desde=2026-11-01&hasta=2026-11-30"],
  ["16-estado-situacion", "/api/operator/reports/balance-sheet?corte=2026-11-30"],
  ["17-impuestos", "/api/operator/reports/taxes-aux?desde=2026-11-01&hasta=2026-11-30&nodo=todo"],
  ["17b-impuestos-detallados", "/api/operator/reports/taxes-detail?desde=2026-11-01&hasta=2026-11-30"],
  ["18-cartera-cxc", "/api/operator/reports/cartera?hasta=2026-11-30&vista=cxc"],
  ["18b-cartera", "/api/operator/reports/cartera?hasta=2026-11-30"],
  ["19-proveedores", "/api/operator/reports/proveedores"],
  ["20-notas-credito-proveedores", "/api/operator/reports/notas-credito-proveedores?desde=2026-11-01&hasta=2026-11-30"],
];

test("sin datos: cada exportación abre (Excel con hojas, PDF) y dice «sin datos»", async ({ page }, info) => {
  test.skip(info.project.name !== "desktop", "Basta una vez: son descargas por URL");
  const token = randomUUID();
  const restaurant = await db.restaurant.create({
    data: {
      name: "Comercio sin movimientos", slug: `contab-empty-${token}`, country: "CO",
      enabledModules: ["accounting", "purchasing"], businessDayCutoffHour: 0,
      kitchenPrintEnabled: false, barPrintEnabled: false, invoiceAutoPrint: false,
    },
  });
  tenants.push(restaurant.id);
  const password = `Empty-${token}`;
  const user = await db.user.create({
    data: { restaurantId: restaurant.id, role: "operator", name: "QA", email: `contab-empty-${token}@example.test`, passwordHash: await bcrypt.hash(password, 4) },
  });
  await login(page, user.email!, password);
  const dir = outDir(info, "empty");
  for (const [name, url] of EXPORT_URLS) {
    for (const format of ["xlsx", "pdf"] as const) {
      const res = await page.request.get(`${url}${url.includes("?") ? "&" : "?"}format=${format}`);
      expect(res.status(), `${name}.${format}`).toBe(200);
      const bytes = Buffer.from(await res.body());
      writeFileSync(path.join(dir, `${name}.${format}`), bytes);
      const { text, sheets } = await fileText(bytes, format);
      if (format === "xlsx") expect(sheets, name).toBeGreaterThan(0);
      expect(keyLike(text), `${name}.${format}`).toEqual([]);
      // «Sin datos» (o, en el Excel propio de proveedores, su nota de lista vacía).
      const empty = [es.accountingExport!.noRows!, es.opSupplierReport!.empty!];
      expect(empty.some((msg) => text.includes(msg)), `${name}.${format}`).toBe(true);
    }
  }
});

