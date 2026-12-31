import { test, expect, type Locator } from "@playwright/test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import ExcelJS from "exceljs";
import { extractText, getDocumentProxy } from "unpdf";
import { seedPracticed, supplierName } from "../integration/practiced-fixture";
import { deleteBordersTenant } from "../integration/taxes-period-fixture";
import { db } from "../src/lib/db";
import es from "../messages/es.json";
import en from "../messages/en.json";
import pt from "../messages/pt.json";

const app = new URL(process.env.PLAYWRIGHT_BASE_URL ?? "http://invalid");
test.skip(!["localhost", "127.0.0.1"].includes(app.hostname), "Local test server required");
const path = "/operator/contabilidad?tab=impuestos&month=2026-11";

async function checkLayout(root: Locator) {
  const errors = await root.evaluate((panel) => {
    const overflows = [...panel.querySelectorAll<HTMLElement>("*"), panel].filter((el) =>
      el.clientWidth > 0 && el.scrollWidth > el.clientWidth + 1 && !el.classList.contains("sr-only"));
    const wraps = [...panel.querySelectorAll<HTMLElement>("time, .whitespace-nowrap")].filter((el) =>
      el.offsetHeight > parseFloat(getComputedStyle(el).lineHeight) + 1);
    return [...overflows, ...wraps].map((el) => [el.tagName, el.textContent?.slice(0, 70), el.scrollWidth, el.clientWidth]);
  });
  expect(errors).toEqual([]);
  expect(await root.evaluate((el) => el.getBoundingClientRect().right <= innerWidth + 1)).toBe(true);
}

test("Impuestos · detalle, conciliación, orden, búsqueda y exportación", async ({ page }, info) => {
  const dir = process.env.RETENTION_EVIDENCE ?? info.outputPath();
  mkdirSync(dir, { recursive: true });
  const mobile = info.project.name === "mobile";
  const act = (el: Locator) => mobile ? el.tap() : el.click();
  const fixture = await seedPracticed();
  try {
    await page.route(/^https?:\/\//, (route) =>
      ["localhost", "127.0.0.1"].includes(new URL(route.request().url()).hostname) ? route.fallback() : route.abort());
    const csrf = await (await page.request.get("/api/auth/csrf")).json();
    const res = await page.request.post("/api/auth/callback/credentials", {
      headers: { "X-Auth-Return-Redirect": "1" },
      form: { csrfToken: csrf.csrfToken, email: fixture.email, password: fixture.password, callbackUrl: app.origin + path },
    });
    expect(res.ok()).toBe(true);
    const setLocale = async (value: string) =>
      page.context().addCookies([{ name: "MESAPAY_LOCALE", value, domain: app.hostname, path: "/" }]);
    await setLocale("es");
    const filing = await page.request.post("/api/operator/accounting/declaraciones", {
      data: { form: "retefuente", period: "2026-10", declaredCents: 18_000_00, paidDate: "2026-11-12" },
    });
    expect(filing.status()).toBe(201);
    const { filing: { entryId } } = await filing.json();
    // Un fallo de red en esta sección permite reintentar sin perder el mes.
    await page.route("**/reports/taxes-detail?**", (r) => r.fulfill({ status: 503 }), { times: 1 });
    await page.goto(path);
    const root = page.getByTestId("monthly-retentions");
    await act(root.getByRole("button", { name: es.opImpuestosRep.retRetry }));
    const panel = page.getByTestId("retentions-retefuente").filter({ visible: true });
    const rows = panel.locator('tr[data-row="posted"]');
    await expect(rows).toHaveCount(6);
    await expect(panel).toContainText(supplierName);
    await expect(panel).toContainText("G-0025");
    const other = panel.getByTestId("other-movements");
    const movements = other.locator('tr[data-row="movement"]');
    await expect(movements).toHaveCount(4);
    const payment = movements.filter({ hasText: es.opErp.jSource_taxpay });
    await expect(payment).toContainText("18,000");
    await expect(payment.getByRole("link")).toHaveAttribute("href", new RegExp(entryId));
    await expect(other).not.toContainText(es.opImpuestosRep.retNoBase);
    await expect(other.locator("tfoot")).toContainText("-$ 5,499.50");
    await expect(panel.locator("[data-amount]")).toHaveText(["$ 157,000", "-$ 5,499.50", "$ 151,500.50", "$ 157,000", "$ 0"]);
    await expect(panel).not.toContainText(es.opImpuestosRep.retDifferenceHint);
    const diff = panel.locator('[data-amount="retDocDiff"]');
    const normalColor = await diff.evaluate((el) => getComputedStyle(el).color);
    expect(await panel.locator('[data-amount="retOther"]').evaluate((el) => getComputedStyle(el).color)).toBe(normalColor);
    await expect(rows.filter({ hasText: es.opImpuestosRep.retNoNumber }).getByRole("link", {
      name: es.opImpuestosRep.retViewExpense,
    })).toHaveAttribute("href", /expense=/);
    await expect(panel.getByRole("link", { name: es.opImpuestosRep.retNoDoc })).toHaveCount(0);
    await expect(panel.getByRole("link", { name: "FAC-00452" }).first()).toHaveAttribute("href", /expense=/);
    await expect(panel.getByRole("link", { name: /FV-702/ })).toHaveAttribute("href", /compras\?oc=/);
    await expect(panel.getByRole("link", { name: /#000/ }).first()).toHaveAttribute("href", /comprobantes\//);
    for (const width of mobile ? [390] : [820, 1024, 1120, 1280]) {
      await page.setViewportSize({ width, height: mobile ? 844 : 1000 });
      await page.evaluate(() => document.fonts.ready);
      await checkLayout(root);
      if (mobile) {
        const links = await panel.locator("a").evaluateAll((nodes) => nodes.map((el) => el.getBoundingClientRect().height));
        expect(Math.min(...links)).toBeGreaterThanOrEqual(32);
        const font = await panel.getByRole("button", { name: /proveedor/i }).first().evaluate((el) => getComputedStyle(el).fontFamily);
        expect(font).not.toMatch(/mono/i);
      } else if (width === 1280) {
        expect((await rows.first().locator("td").nth(1).boundingBox())!.width).toBeGreaterThan(190);
        expect(await panel.getByRole("link", { name: /OC-0004/ }).evaluate((el) => el.getClientRects().length)).toBe(1);
      }
      // El scroller del operador corta las capturas más altas que la
      // pantalla. Sólo para la captura se extiende el alto, nunca el ancho.
      const height = Math.ceil((await root.boundingBox())!.height) + 250;
      await page.setViewportSize({ width, height });
      await root.screenshot({ path: join(dir, "retenciones-" + width + ".png"), animations: "disabled", scale: "css" });
      await page.setViewportSize({ width, height: mobile ? 844 : 1000 });
    }
    const col = (name: string) => panel.getByRole("button", { name: new RegExp(name, "i") }).first();
    const supplier = col(es.opImpuestosRep.retSupplier);
    if (mobile) await act(supplier);
    else {
      await supplier.focus();
      await page.keyboard.press("Enter");
    }
    await expect(rows.first()).toContainText(supplierName);
    await act(supplier);
    await expect(rows.first()).toContainText("Molino del Sur");
    const search = panel.getByRole("searchbox");
    await search.fill("sin resultados");
    await expect(panel).toContainText(es.opImpuestosRep.retNoResults);
    await expect(panel).not.toContainText(es.opImpuestosRep.retFiltered);
    await expect(other).toHaveCount(0);
    await search.fill("800400221");
    await expect(rows).toHaveCount(0);
    await expect(movements).toHaveCount(3);
    await expect(other.locator("tfoot")).toContainText("12,500.50");
    await checkLayout(root);
    await search.fill("alamo");
    await expect(other).toHaveCount(0);
    await expect(rows).toHaveCount(2);
    await act(col(es.opImpuestosRep.retConcept));
    await expect(rows.first()).toContainText("Honorarios");
    await search.fill("001802345");
    await expect(rows).toHaveCount(2);
    await expect(panel.locator('[data-amount="retTotal"]')).toContainText("157,000");

    async function download(format: "xlsx" | "pdf", filtered: boolean) {
      const toggle = panel.getByRole("button", { name: es.accountingExport.export, exact: true });
      await act(toggle);
      const item = panel.getByRole("menuitem", { name: format === "xlsx" ? es.accountingExport.excel : es.accountingExport.pdf });
      const [response, download] = await Promise.all([
        page.waitForResponse((r) => r.url().includes("taxes-detail?") && r.url().includes("format=" + format)),
        mobile ? null : page.waitForEvent("download"),
        act(item),
      ]);
      expect(response.ok()).toBe(true);
      expect(response.headers()["content-disposition"]).toMatch(/attachment/);
      const bytes = download ? readFileSync(await download.path()) : await response.body();
      const file = join(dir, "retenciones-" + info.project.name + (filtered ? "-filtrado" : "") + "." + format);
      writeFileSync(file, bytes);
      if (format === "xlsx") {
        const wb = new ExcelJS.Workbook();
        await wb.xlsx.load(bytes as unknown as ArrayBuffer);
        const sheet = wb.worksheets[0]!;
        const data = sheet.getSheetValues().slice(1).filter(Boolean).map((r) => Array.isArray(r) ? r.slice(1) : []);
        const records = data.filter((r) => r[0] instanceof Date);
        expect(records).toHaveLength(filtered ? 2 : 10);
        expect(records.filter((r) => typeof r[7] === "number")).toHaveLength(filtered ? 2 : 6);
        expect(data.at(-1)).toEqual([157000, -5499.50, 151500.50, 157000, 0]);
        expect(sheet.getRow(sheet.rowCount).getCell(2).numFmt).not.toContain("[Red]");
        expect(sheet.getRow(sheet.rowCount).getCell(5).font.color?.argb).not.toBe("FFB42318");
        const movements = records.filter((r) => r[7] == null);
        if (filtered) expect(movements).toHaveLength(0);
        else {
          expect(movements).toHaveLength(4);
          expect(movements.find((r) => r[3] === es.opErp.jSource_taxpay)?.[5]).toBe(-18000);
          expect(data.find((r) => r[1] === es.opImpuestosRep.retOtherTotal)?.[5]).toBe(-5499.50);
          expect(data.find((r) => String(r[1]).startsWith("Subtotal · Cuenta"))?.[7]).toBe(65000);
        }
        const firstExpense = records.find((r) => r[3] === "FAC-00452")!;
        expect(firstExpense.slice(1, 4)).toEqual([supplierName, "001.802.345-6", "FAC-00452"]);
        expect(firstExpense.slice(5, 8)).toEqual([440000, 0.10, 44000]);
        expect(data.some((r) => String(r[1]).startsWith("Subtotal") && r[7] === 44000)).toBe(true);
        expect(data.find((r) => r[1] === (filtered ? es.opImpuestosRep.retFiltered : es.opImpuestosRep.retTotal))?.[7])
          .toBe(filtered ? 76000 : 157000);
        if (!filtered) expect(records.find((r) => r[3] === "FV-702")?.[6]).toBe(0.025);
      } else {
        const pdf = await getDocumentProxy(new Uint8Array(bytes));
        const { text } = await extractText(pdf, { mergePages: true });
        expect(text).toContain("FAC-00452");
        expect(text).toContain("Subtotal");
        expect(text).toContain("151,500.50");
        expect(text).toContain("157,000");
        expect(text).toContain("5,499.50");
        expect(text.includes(es.opImpuestosRep.retMovements)).toBe(!filtered);
        if (!filtered) {
          expect(text).toContain("18,000");
          expect(text).toContain(es.opErp.jSource_taxpay);
        }
        expect(text.includes("FV-702")).toBe(!filtered);
        if (filtered) expect(text).toContain("76,000");
        if (!filtered) {
          expect(text).toMatch(/~\s*2.50/);
          expect(text).toContain("OC-0004");
          expect(text).toContain("Anulado");
          expect(text).toContain("Reversa");
          expect(text).toContain("236505");
        }
      }
    }
    for (const filtered of [true, false]) {
      if (!filtered) await search.fill("");
      await download("xlsx", filtered);
      await download("pdf", filtered);
    }
    await act(col(es.opReportes.colDate));
    await act(col(es.opReportes.colDate));
    await expect(rows.first()).toContainText("30/11/2026");
    await act(root.getByRole("button", { name: es.opImpuestosRep.taxKind_reteica, exact: true }));
    await expect(root).toContainText("0.414");
    await expect(root.getByTestId("other-movements")).toHaveCount(0);
    await act(root.getByRole("button", { name: es.opImpuestosRep.taxKind_reteiva, exact: true }));
    await expect(root).toContainText("15.00");
    for (const [locale, messages] of [["en", en], ["pt", pt]] as const) {
      await setLocale(locale);
      await page.goto(path);
      await expect(rows).toHaveCount(6);
      await expect(panel.getByRole("searchbox", { name: messages.opImpuestosRep.retSearch })).toBeVisible();
      await checkLayout(root);
      if (!mobile) {
        for (const width of [820, 1024, 1120, 1280]) {
          await page.setViewportSize({ width, height: 1000 });
          await checkLayout(root);
        }
      }
    }
    await setLocale("es");
    await page.goto("/operator/reportes/impuestos?desde=2026-11-01&hasta=2026-11-30&abrir=retefuente");
    await expect(rows).toHaveCount(6);
    await checkLayout(panel);
    const all = await page.request.get("/api/operator/reports/taxes-aux?desde=2026-11-01&hasta=2026-11-30&nodo=todo&format=xlsx");
    expect(all.ok()).toBe(true);
    const complete = await new ExcelJS.Workbook().xlsx.load(await all.body() as unknown as ArrayBuffer);
    const details = complete.worksheets.slice(-3);
    expect(details.map((s) => s.name)).toEqual([
      es.opImpuestosRep.tile_retefuente, es.opImpuestosRep.tile_reteiva, es.opImpuestosRep.tile_reteica,
    ]);
    const rates = details[2]!.getColumn(7).values;
    expect(rates).toContain(0.00414);
    // Sólo el comercio de la prueba. Se conserva el asiento ya generado.
    await db.expense.updateMany({ where: { restaurantId: fixture.restaurantId, number: 25 }, data: { retefuenteCents: 1199999 } });
    await page.goto(path);
    await expect(diff).toContainText("0.01");
    expect(await diff.evaluate((el) => getComputedStyle(el).color)).not.toBe(normalColor);
    await expect(panel).toContainText(es.opImpuestosRep.retDifferenceHint);
    await checkLayout(root);
    const mismatch = await page.request.get("/api/operator/reports/taxes-detail?desde=2026-11-01&hasta=2026-11-30&retencion=retefuente&format=xlsx");
    const sheet = (await new ExcelJS.Workbook().xlsx.load(await mismatch.body() as unknown as ArrayBuffer)).worksheets[0]!;
    expect(sheet.getRow(sheet.rowCount).getCell(5).value).toBe(0.01);
    expect(sheet.getRow(sheet.rowCount).getCell(5).font.color?.argb).toBe("FFB42318");
    await page.goto(path.replace("2026-11", "2026-09"));
    await expect(panel).toContainText(es.opImpuestosRep.retEmpty);
  } finally {
    await deleteBordersTenant(fixture.restaurantId);
    await db.$disconnect();
  }
});
