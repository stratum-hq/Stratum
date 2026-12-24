import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { createProject, type Template } from "../index.js";
import { createPresetProject } from "../preset-project.js";
import type { StackPreset } from "../matrix.js";

// These tests read the generated files only. They do not run npm install,
// so they check that each script can find its files, not that it runs.

type DevRunner = "tsx" | "tsc-watch";

interface GeneratedPackage {
  scripts: Record<string, string>;
  devDependencies: Record<string, string>;
}

function readJson<T>(file: string): T {
  return JSON.parse(fs.readFileSync(file, "utf8")) as T;
}

/**
 * Assert that every file a script names is one the scaffold writes or the build emits.
 *
 * @param projectDir - The directory of the generated project.
 * @param entry - The entry file the scaffold writes, relative to `src/`, without extension.
 * @param runner - The tool that the dev script must use to run the TypeScript source.
 */
function expectScriptsResolve(projectDir: string, entry: string, runner: DevRunner): void {
  const pkg = readJson<GeneratedPackage>(path.join(projectDir, "package.json"));
  const { dev, build, start } = pkg.scripts;

  // tsc with no tsconfig.json prints its help text and exits 1.
  expect(build).toBe("tsc");
  const tsconfigPath = path.join(projectDir, "tsconfig.json");
  expect(fs.existsSync(tsconfigPath)).toBe(true);
  const { compilerOptions } = readJson<{
    compilerOptions: { rootDir: string; outDir: string };
  }>(tsconfigPath);

  expect(fs.existsSync(path.join(projectDir, "src", `${entry}.ts`))).toBe(true);

  // tsc writes <rootDir>/<path>.ts to <outDir>/<path>.js.
  expect(compilerOptions.outDir).toBe("dist");
  const emitted = path.posix.relative(compilerOptions.rootDir, `src/${entry}`);
  expect(start).toBe(`node dist/${emitted}.js`);

  // Node.js 22.12 cannot run a .ts file without a flag, so dev needs a TypeScript runner.
  if (runner === "tsx") {
    expect(dev).toBe(`tsx watch --env-file=.env src/${entry}.ts`);
  } else {
    // NestJS injection needs the decorator metadata that tsc emits and tsx does not.
    expect(dev).toBe(`tsc-watch --onSuccess "node --env-file=.env dist/${emitted}.js"`);
    expect(pkg.devDependencies["tsx"]).toBeUndefined();
  }
  expect(pkg.devDependencies[runner]).toBeDefined();

  // tsc rejects a source file outside rootDir with TS6059.
  const rootDir = path.resolve(projectDir, compilerOptions.rootDir);
  for (const imported of relativeImports(path.join(projectDir, "src"))) {
    expect(fs.existsSync(imported)).toBe(true);
    expect(path.relative(rootDir, imported).startsWith("..")).toBe(false);
  }
}

/**
 * Return the TypeScript file behind each relative import in the .ts files under a directory.
 *
 * @param dir - The directory to read. The function reads its subdirectories too.
 */
function relativeImports(dir: string): string[] {
  const found: string[] = [];
  for (const dirent of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, dirent.name);
    if (dirent.isDirectory()) {
      found.push(...relativeImports(file));
      continue;
    }
    if (!file.endsWith(".ts")) continue;
    const source = fs.readFileSync(file, "utf8");
    // NodeNext resolution needs the .js extension; the source file is the .ts next to it.
    for (const match of source.matchAll(/from "(\.{1,2}\/[^"]+)\.js"/g)) {
      found.push(path.resolve(path.dirname(file), `${match[1]}.ts`));
    }
  }
  return found;
}

function expectReadmeRunsDevScript(projectDir: string): void {
  const readme = fs.readFileSync(path.join(projectDir, "README.md"), "utf8");
  expect(readme).toContain("npm run dev");
  expect(readme).not.toMatch(/node --env-file=\.env src\//);
}

describe("generated package scripts", () => {
  let tmpDir: string;
  let projectDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "stratum-scripts-test-"));
    projectDir = path.join(tmpDir, "test-project");
    fs.mkdirSync(projectDir, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const templates: Template[] = ["express", "fastify"];
  for (const template of templates) {
    it(`point at files that the ${template} template creates or builds`, () => {
      createProject("test-project", template, projectDir, true);
      expectScriptsResolve(projectDir, "index", "tsx");
    });

    it(`tell the reader of the ${template} README to run the dev script`, () => {
      createProject("test-project", template, projectDir, true);
      expectReadmeRunsDevScript(projectDir);
    });

    it(`list the generated tsconfig.json in the ${template} README project structure`, () => {
      createProject("test-project", template, projectDir, true);
      const readme = fs.readFileSync(path.join(projectDir, "README.md"), "utf8");
      expect(readme).toMatch(/^├── tsconfig\.json/m);
    });
  }

  it("give the express template the pg type declarations that tsc needs", () => {
    createProject("test-project", "express", projectDir, true);
    const pkg = readJson<GeneratedPackage>(path.join(projectDir, "package.json"));
    expect(pkg.devDependencies["@types/pg"]).toBeDefined();
  });

  const presets: Array<[StackPreset, string]> = [
    [{ database: "postgres", strategy: "rls", orm: "pg", framework: "express" }, "index"],
    [{ database: "postgres", strategy: "rls", orm: "pg", framework: "none" }, "index"],
    [{ database: "mysql", strategy: "table-prefix", orm: "pg", framework: "nestjs" }, "main"],
    [{ database: "postgres", strategy: "rls", orm: "knex", framework: "express" }, "index"],
    [{ database: "mysql", strategy: "database", orm: "pg", framework: "nestjs" }, "main"],
  ];
  for (const [preset, entry] of presets) {
    const label = `${preset.database}-${preset.strategy}-${preset.orm}-${preset.framework}`;

    it(`point at files that the ${label} preset creates or builds`, () => {
      createPresetProject("test-project", preset, projectDir, true);
      expectScriptsResolve(projectDir, entry, preset.framework === "nestjs" ? "tsc-watch" : "tsx");
    });

    // The knex presets are the only ones with a relative import out of src/.
    // Without this check, the rootDir loop above can pass on an empty list.
    if (preset.orm === "knex") {
      it(`find the knexfile.ts import in the ${label} preset`, () => {
        createPresetProject("test-project", preset, projectDir, true);
        expect(relativeImports(path.join(projectDir, "src"))).toContain(path.join(projectDir, "knexfile.ts"));
      });
    }

    it(`tell the reader of the ${label} README to run the dev script`, () => {
      createPresetProject("test-project", preset, projectDir, true);
      expectReadmeRunsDevScript(projectDir);
    });
  }
});
