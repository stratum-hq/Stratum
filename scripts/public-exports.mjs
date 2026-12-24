// The public exports of each published package, as scripts/public-exports.json
// records them (FR-release-3). `npm run exports:write` writes the file again.
// The declaration files of the packages give the names, so build the packages
// before you run this.

import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
export const LIST = join(ROOT, "scripts", "public-exports.json");
export const UPDATE_COMMAND = "npm run exports:write";

/**
 * Return the file that declares the names of one `exports` target, or null for a
 * file with no names, such as a style sheet. A target with no declaration file
 * (@stratum-hq/create) gives its source file, and a user sees only its values.
 */
function declarations(dir, target) {
  const file = typeof target === "string" ? target : (target.types ?? target.default);
  if (!/\.[cm]?[jt]s$/.test(file)) return null;
  const types = join(dir, file.replace(/(\.d)?\.([cm]?)[jt]s$/, ".d.$2ts"));
  if (existsSync(types)) return { file: types, valuesOnly: false };
  const source = join(dir, file.replace("/dist/", "/src/").replace(/js$/, "ts"));
  if (!existsSync(source)) throw new Error(`${join(dir, file)} is missing. Run \`npm run build\`.`);
  return { file: source, valuesOnly: true };
}

/** Return true when a user can use the export at run time. */
function isValue(checker, symbol) {
  while (symbol.flags & ts.SymbolFlags.Alias) {
    if (symbol.declarations.some(ts.isTypeOnlyImportOrExportDeclaration)) return false;
    symbol = checker.getImmediateAliasedSymbol(symbol);
  }
  return Boolean(symbol.flags & ts.SymbolFlags.Value);
}

/** Return the sorted value names and type names of one declaration file. */
function names(program, { file, valuesOnly }) {
  const checker = program.getTypeChecker();
  const module = checker.getSymbolAtLocation(program.getSourceFile(file));
  const values = [];
  const types = [];
  for (const symbol of module ? checker.getExportsOfModule(module) : []) {
    (isValue(checker, symbol) ? values : types).push(symbol.name);
  }
  return valuesOnly ? { values: values.sort() } : { values: values.sort(), types: types.sort() };
}

/** Return package name -> `exports` key -> names, for each package that npm gets. */
export function readPublicExports() {
  const entries = [];
  for (const folder of readdirSync(join(ROOT, "packages")).sort()) {
    const dir = join(ROOT, "packages", folder);
    if (!existsSync(join(dir, "package.json"))) continue;
    const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
    if (manifest.private) continue;
    for (const [key, target] of Object.entries(manifest.exports ?? {})) {
      entries.push({ name: manifest.name, key, source: declarations(dir, target) });
    }
    // A package with no entry point, such as a name reservation, stays in the list.
    if (!manifest.exports) entries.push({ name: manifest.name });
  }

  const program = ts.createProgram(
    entries.flatMap(({ source }) => (source ? [source.file] : [])),
    {
      module: ts.ModuleKind.NodeNext,
      moduleResolution: ts.ModuleResolutionKind.NodeNext,
      target: ts.ScriptTarget.ES2022,
      skipLibCheck: true,
      noEmit: true,
      types: ["node"],
    },
  );

  const list = {};
  for (const { name, key, source } of entries) {
    list[name] ??= {};
    if (key) list[name][key] = source ? names(program, source) : {};
  }
  return list;
}

if (process.argv[1] === fileURLToPath(import.meta.url) && process.argv.includes("--write")) {
  writeFileSync(LIST, `${JSON.stringify(readPublicExports(), null, 2)}\n`);
}
