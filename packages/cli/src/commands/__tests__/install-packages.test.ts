import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from "vitest";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { stripVTControlCharacters } from "node:util";
import { init } from "../init.js";
import { scaffold } from "../scaffold.js";
import { select, confirm } from "../../utils/prompt.js";

vi.mock("../../utils/prompt.js", () => ({
  select: vi.fn(),
  confirm: vi.fn(),
  ask: vi.fn(),
}));

/** The package of each import in the written files, without relative and alias paths. */
function importedPackages(dir: string): string[] {
  const names = new Set<string>();
  for (const file of fs.readdirSync(dir, { recursive: true, encoding: "utf8" })) {
    if (!/\.tsx?$/.test(file)) continue;
    const source = fs.readFileSync(path.join(dir, file), "utf8");
    for (const [, spec] of source.matchAll(/^(?:import|export)\s[^;]*?from\s+["']([^"']+)["']/gm)) {
      if (spec.startsWith(".") || spec.startsWith("@/") || spec.startsWith("node:")) continue;
      names.add(spec.split("/").slice(0, spec.startsWith("@") ? 2 : 1).join("/"));
    }
  }
  return [...names].sort();
}

/** The package names of each `npm install` command in the output. */
function installedPackages(output: string): string[] {
  return [...stripVTControlCharacters(output).matchAll(/npm install (.+)$/gm)]
    .flatMap(([, args]) => args.trim().split(/\s+/))
    .filter((arg) => !arg.startsWith("-"))
    .map((arg) => arg.replace(/(?<=.)@[^@/]*$/, ""));
}

let detectDir: string;
let outDir: string;
let logSpy: ReturnType<typeof vi.spyOn>;
let cwdSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.clearAllMocks();
  detectDir = fs.mkdtempSync(path.join(os.tmpdir(), "stratum-cli-install-detect-"));
  outDir = fs.mkdtempSync(path.join(os.tmpdir(), "stratum-cli-install-out-"));
  logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
  cwdSpy = vi.spyOn(process, "cwd").mockReturnValue(detectDir);
});

afterEach(() => {
  fs.rmSync(detectDir, { recursive: true, force: true });
  fs.rmSync(outDir, { recursive: true, force: true });
  logSpy.mockRestore();
  cwdSpy.mockRestore();
});

const output = () => logSpy.mock.calls.flat().join("\n");

/** Return the imported packages that neither the output nor the project names. */
function missing(projectDependencies: string[]): string[] {
  const known = new Set([...installedPackages(output()), ...projectDependencies]);
  return importedPackages(outDir).filter((name) => !known.has(name));
}

// Each project has the packages that init detects, and no other package.
const PROJECTS = [
  [],
  ["express", "pg"],
  ["fastify", "@prisma/client", "react"],
  ["next", "drizzle-orm", "react"],
];
// The order of the framework and ORM questions of init.
const FRAMEWORKS = [0, 1, 2, 3, 4, 5];
const ORMS = [0, 1, 2, 3];

describe("the install command of stratum init", () => {
  it.each([0, 1])("names each package that the written files import (integration path %i)", async (integration) => {
    const gaps: string[] = [];
    const runs = [
      // A project without a package.json answers each question.
      ...FRAMEWORKS.flatMap((framework) =>
        ORMS.map((orm) => ({ dependencies: [] as string[], answers: [framework, integration, orm] })),
      ),
      ...PROJECTS.slice(1).map((dependencies) => ({ dependencies, answers: [integration] })),
    ];
    for (const { dependencies, answers } of runs) {
      fs.rmSync(path.join(detectDir, "package.json"), { force: true });
      if (dependencies.length > 0) {
        const manifest = { dependencies: Object.fromEntries(dependencies.map((name) => [name, "*"])) };
        fs.writeFileSync(path.join(detectDir, "package.json"), JSON.stringify(manifest));
      }
      fs.rmSync(outDir, { recursive: true, force: true });
      logSpy.mockClear();
      (select as Mock).mockReset();
      for (const answer of answers) (select as Mock).mockResolvedValueOnce(answer);
      (confirm as Mock).mockResolvedValue(true);

      await init({ out: outDir });

      const names = missing(dependencies);
      if (names.length > 0) gaps.push(`${JSON.stringify({ dependencies, answers })}: ${names.join(" ")}`);
    }
    expect(gaps).toEqual([]);
  });
});

describe("the install command of stratum scaffold prisma", () => {
  it("names each package that the written file imports", async () => {
    await scaffold(["prisma"], { out: outDir });
    expect(importedPackages(outDir)).toContain("@stratum-hq/sdk");
    expect(missing([])).toEqual([]);
  });
});
