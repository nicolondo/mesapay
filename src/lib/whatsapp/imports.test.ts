import path from "node:path";
import ts from "typescript";
import { expect, it } from "vitest";

function verifyGraph(app: boolean) {
  const root = process.cwd();
  const config = ts.readConfigFile(path.join(root, "tsconfig.json"), ts.sys.readFile);
  const { options } = ts.parseJsonConfigFileContent(config.config, ts.sys, root);
  const forbidden = app ? ["baileys", "baileys-core"] : ["server-only", "@/auth", "next", "next-intl/server"];
  const seen = new Set<string>();
  const failures: string[] = [];

  function visit(file: string, chain: string[]) {
    if (seen.has(file)) return;
    seen.add(file);
    const source = ts.createSourceFile(file, ts.sys.readFile(file)!, ts.ScriptTarget.Latest);
    function follow(specifier: string) {
      const trail = [...chain, specifier];
      if (!app && specifier === "baileys" && !file.endsWith("/lib/whatsapp/baileysTransport.ts")) failures.push(trail.join(" -> "));
      if (forbidden.some(name => specifier === name || specifier === name + ".js" || specifier.startsWith(name + "/"))) {
        failures.push(trail.join(" -> "));
        return;
      }
      if (!specifier.startsWith(".") && !specifier.startsWith("@/")) return;
      const resolved = ts.resolveModuleName(specifier, file, options, ts.sys).resolvedModule;
      if (!resolved && /\.(css|svg|png|woff2?)$/.test(specifier)) return;
      if (!resolved || (!app && /^src\/auth(?:\.|\/)/.test(path.relative(root, resolved.resolvedFileName)))) {
        failures.push(trail.join(" -> "));
      } else if (!resolved.isExternalLibraryImport) {
        visit(resolved.resolvedFileName, trail);
      }
    }
    function walk(node: ts.Node) {
      if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
          node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
        follow(node.moduleSpecifier.text);
      }
      if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference) &&
          ts.isStringLiteralLike(node.moduleReference.expression)) follow(node.moduleReference.expression.text);
      if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === "require"))) {
        const [arg] = node.arguments;
        if (arg && ts.isStringLiteralLike(arg)) follow(arg.text);
        // Los dos catálogos de idioma son JSON locales, sin imports propios.
        else if (!(app && arg && ts.isTemplateExpression(arg) && /^(\.\.\/)+messages\/(crm-mcp\/)?$/.test(arg.head.text) &&
          arg.templateSpans.length === 1 && arg.templateSpans[0].literal.text === ".json")) {
          failures.push([...chain, "dynamic import"].join(" -> "));
        }
      }
      ts.forEachChild(node, walk);
    }
    walk(source);
  }

  const files = (app ? ["src/app"] : ["src/lib/whatsapp", "src/worker"]).flatMap(dir =>
    ts.sys.readDirectory(path.join(root, dir), [".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs"]));
  for (const file of files) visit(file, [path.relative(root, file)]);
  expect(seen.size).toBeGreaterThan(0);
  expect(failures).toEqual([]);
}

it("keeps the WhatsApp and worker graph importable by standalone Node", () => verifyGraph(false));
it("keeps Baileys out of the entire Next application graph", () => verifyGraph(true), 30_000);
