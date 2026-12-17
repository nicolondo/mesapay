import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const datafonosDir = dirname(fileURLToPath(import.meta.url));
const settingsDir = join(datafonosDir, "..");

describe("operador › Datáfonos no expone la llave del datáfono", () => {
  it("la página no importa maskBusinessCode ni businessCodeProblem", () => {
    const src = readFileSync(join(datafonosDir, "page.tsx"), "utf8");
    expect(src).not.toMatch(/maskBusinessCode/);
    expect(src).not.toMatch(/businessCodeProblem/);
    expect(src).toMatch(/terminalKeyConfigured/);
  });

  it("el cliente solo recibe terminalKeyConfigured (boolean), sin máscara ni API de llave", () => {
    const src = readFileSync(join(datafonosDir, "DatafonosClient.tsx"), "utf8");
    expect(src).not.toMatch(/terminal-business-code/);
    expect(src).not.toMatch(/maskBusinessCode/);
    expect(src).toMatch(/terminalKeyConfigured:\s*boolean/);
    expect(src).not.toMatch(/businessCode/);
  });

  it("la tarjeta de ajustes no pasa la llave al cliente", () => {
    const src = readFileSync(join(settingsDir, "page.tsx"), "utf8");
    expect(src).not.toMatch(/maskBusinessCode/);
    expect(src).toMatch(/cloudTerminalBusinessCode/);
    expect(src).toMatch(/usableTerminalDevices/);
  });
});