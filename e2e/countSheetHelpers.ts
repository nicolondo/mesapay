import { expect, type Locator, type Page } from "@playwright/test";

export const countUncountedDialog = (page: Page) => page.getByRole("alertdialog");
export const countSheet = (page: Page) => page.getByRole("dialog", { name: "Conteo físico", exact: true });
export const countSearch = (page: Page) => page.getByLabel("Buscar insumo en el conteo…", { exact: true });
export const quantityField = (page: Page, name: string) => page.getByLabel(`Conteo de ${name}`, { exact: true });

export async function expectUncountedWarning(page: Page, uncounted: number, total: number) {
  const dialog = countUncountedDialog(page);
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText(String(uncounted));
  await expect(dialog).toContainText(String(total));
}

export async function clickUncountedPrimary(page: Page, label: string) {
  const dialog = countUncountedDialog(page);
  await dialog.getByRole("button", { name: label, exact: true }).click();
  await expect(dialog).toHaveCount(0);
}

export async function clickUncountedProceed(page: Page, label: string) {
  const dialog = countUncountedDialog(page);
  await dialog.getByRole("button", { name: label, exact: true }).click();
  await expect(dialog).toHaveCount(0);
}

/** Tras «Ver preliminar» o «Iniciar definitivo» si el aviso aparece, continúa. */
export async function advancePastUncountedIfNeeded(
  page: Page,
  proceedLabel: "Ver preliminar de todos modos" | "Iniciar conteo definitivo",
) {
  const dialog = countUncountedDialog(page);
  if (await dialog.isVisible().catch(() => false)) {
    await clickUncountedProceed(page, proceedLabel);
  }
}

export async function expectSelectionCovers(value: string) {
  expect(value.length).toBeGreaterThan(0);
}

export async function focusTrapCycles(dialog: Locator, primaryName: string, proceedName: string) {
  const primary = dialog.getByRole("button", { name: primaryName, exact: true });
  const proceed = dialog.getByRole("button", { name: proceedName, exact: true });
  await proceed.focus();
  await proceed.press("Tab");
  await expect(primary).toBeFocused();
  await primary.press("Shift+Tab");
  await expect(proceed).toBeFocused();
}