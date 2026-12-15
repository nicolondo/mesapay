import path from "node:path";
import ts from "typescript";
import { expect, it } from "vitest";

it("keeps the entire WhatsApp module graph importable by a standalone Node process", () => {
  const root = process.cwd();
  const config = ts.readConfigFile(path.join(root, "tsconfig.json"), ts.sys.readFile);
  const { options } = ts.parseJsonConfigFileContent(config.config, ts.sys, root);
  const forbidden = ["server-only", "@/auth", "next/headers", "next/server", "next-intl/server"];
  const seen = new Set<string>();
  const failures: string[] = [];

  function visit(file: string, chain: string[]) {
    if (seen.has(file)) return;
    seen.add(file);
    const source = ts.createSourceFile(file, ts.sys.readFile(file)!, ts.ScriptTarget.Latest);
    function follow(specifier: string) {
      const trail = [...chain, specifier];
      if (forbidden.some(name => specifier === name || specifier === name + ".js" || specifier.startsWith(name + "/"))) {
        failures.push(trail.join(" -> "));
        return;
      }
      if (!specifier.startsWith(".") && !specifier.startsWith("@/")) return;
      const resolved = ts.resolveModuleName(specifier, file, options, ts.sys).resolvedModule;
      if (!resolved || /^src\/auth(?:\.|\/)/.test(path.relative(root, resolved.resolvedFileName))) {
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
        else failures.push([...chain, "dynamic import"].join(" -> "));
      }
      ts.forEachChild(node, walk);
    }
    walk(source);
  }

  const files = ["src/lib/whatsapp", "src/worker"].flatMap(dir =>
    ts.sys.readDirectory(path.join(root, dir), [".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs"]));
  for (const file of files) visit(file, [path.relative(root, file)]);
  expect(seen.size).toBeGreaterThan(0);
  expect(failures).toEqual([]);
});
