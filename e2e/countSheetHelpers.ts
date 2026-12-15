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

/** Ningún botón del aviso puede salirse del cuadro del alertdialog. */
export async function expectUncountedDialogButtonsWithin(dialog: Locator) {
  const panel = await dialog.boundingBox();
  expect(panel).not.toBeNull();
  const buttons = dialog.getByRole("button");
  const count = await buttons.count();
  expect(count).toBeGreaterThan(0);
  for (let index = 0; index < count; index++) {
    const box = await buttons.nth(index).boundingBox();
    expect(box).not.toBeNull();
    expect(box!.x).toBeGreaterThanOrEqual(panel!.x - 1);
    expect(box!.y).toBeGreaterThanOrEqual(panel!.y - 1);
    expect(box!.x + box!.width).toBeLessThanOrEqual(panel!.x + panel!.width + 1);
    expect(box!.y + box!.height).toBeLessThanOrEqual(panel!.y + panel!.height + 1);
  }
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
  await primary.focus();
  await primary.press("Tab");
  await expect(proceed).toBeFocused();
  await proceed.press("Shift+Tab");
  await expect(primary).toBeFocused();
}