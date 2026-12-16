import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";

// El registro reemplaza un modelo retirado por otro de su familia. Opus 5.5,
// Sonnet 5.5 y Fable rechazan con 400 el tool_choice forzado ("tool"/"any"),
// y un 400 no dispara el reemplazo: la función quedaría rota. Para obtener
// JSON se usa structuredOutput() de ./messages. Esta guarda vigila el código
// nuevo que llegue a src/ (p. ej. otra función de chartAi).
const forced = /tool_choice\s*:\s*\{[^}]*type\s*:\s*["'`](?:tool|any)["'`]/;

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) return sources(file);
    return /\.(ts|tsx)$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [file] : [];
  });
}

it("ningún punto de llamada de src/ fuerza tool_choice", () => {
  const root = path.resolve(__dirname, "../../..");
  const offenders = sources(root).filter(file => forced.test(readFileSync(file, "utf8")))
    .map(file => path.relative(root, file));
  expect(offenders).toEqual([]);
});

it("la guarda reconoce las formas forzadas y deja pasar auto y none", () => {
  expect(forced.test('tool_choice: { type: "tool", name: X }')).toBe(true);
  expect(forced.test("tool_choice: {\n  type: 'any' }")).toBe(true);
  expect(forced.test('tool_choice: { type: "auto" as const }')).toBe(false);
  expect(forced.test('tool_choice: { type: "none" }')).toBe(false);
});
