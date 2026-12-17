import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const dir = dirname(fileURLToPath(import.meta.url));

describe("operador › Datáfonos no expone la llave del datáfono", () => {
  it("la página no importa maskBusinessCode ni businessCodeProblem", () => {
    const src = readFileSync(join(dir, "page.tsx"), "utf8");
    expect(src).not.toMatch(/maskBusinessCode/);
    expect(src).not.toMatch(/businessCodeProblem/);
  });

  it("el cliente no llama la API ni muestra la llave enmascarada", () => {
    const src = readFileSync(join(dir, "DatafonosClient.tsx"), "utf8");
    expect(src).not.toMatch(/terminal-business-code/);
    expect(src).not.toMatch(/maskBusinessCode/);
    expect(src).not.toMatch(/businessCode/);
  });
});