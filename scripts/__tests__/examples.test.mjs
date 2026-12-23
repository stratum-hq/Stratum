// The framework examples are copied into real applications, so they must show
// the safe tenant binding. Since v1.3.0 the SDK ignores the client-supplied
// X-Tenant-ID header when JWT verification is on. An example that reads that
// header itself teaches the pattern the release closed.
//
// The examples are not workspace packages, so no package typecheck covers
// them. These tests compile each example against the workspace sources of the
// @stratum-hq packages, so an SDK change that breaks an example fails here.

import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const EXAMPLES_DIR = join(ROOT, "examples");
const TSC = join(ROOT, "node_modules", "typescript", "bin", "tsc");

const FRAMEWORK_EXAMPLES = ["with-express", "with-hono", "with-nextjs", "with-better-auth"];

// Workspace packages the examples import, mapped to their sources so the
// check does not need a prior build.
const WORKSPACE_PACKAGES = ["core", "lib", "sdk", "hono", "db-adapters"];

// Third-party modules the examples need but the root install does not carry.
// Each stub declares only the surface the examples use, copied from the real
// type definitions. A stub applies only when its package is absent, so a root
// install that has the package type-checks the example against the real types.
const OPTIONAL_THIRD_PARTY = {
  "with-hono": {
    "@hono/node-server": `
      export function serve(
        options: { fetch: (request: Request) => Response | Promise<Response>; port?: number },
        listeningListener?: (info: { address: string; port: number }) => void,
      ): unknown;`,
  },
  "with-nextjs": {
    "next/server": `
      export class NextRequest extends Request {
        readonly nextUrl: URL;
      }
      export class NextResponse<Body = unknown> extends Response {
        static json<JsonBody>(body: JsonBody, init?: ResponseInit): NextResponse<JsonBody>;
        static next(init?: { request?: { headers?: Headers } }): NextResponse;
      }`,
    "next/headers": `
      export function headers(): Promise<Headers>;`,
    jose: `
      export interface JWTPayload { [propName: string]: unknown }
      export function jwtVerify(
        jwt: string | Uint8Array,
        key: Uint8Array,
        options?: { algorithms?: string[] },
      ): Promise<{ payload: JWTPayload }>;`,
  },
};

function sourceFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...sourceFiles(full));
    else if (/\.(ts|tsx)$/.test(entry.name)) out.push(full);
  }
  return out;
}

function isComment(line) {
  const trimmed = line.trim();
  return trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("/*");
}

function isInstalled(specifier) {
  const pkg = specifier.startsWith("@") ? specifier.split("/").slice(0, 2).join("/") : specifier.split("/")[0];
  return existsSync(join(ROOT, "node_modules", pkg, "package.json"));
}

const tempDirs = [];

afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

describe("framework examples", () => {
  describe.each(FRAMEWORK_EXAMPLES)("%s", (name) => {
    const exampleDir = join(EXAMPLES_DIR, name);

    it("does not read the tenant from the X-Tenant-ID header in code", () => {
      const files = sourceFiles(join(exampleDir, "src"));
      // An empty list makes this check pass without reading any code.
      expect(files.length).toBeGreaterThan(0);
      const offenders = [];
      for (const file of files) {
        readFileSync(file, "utf8")
          .split("\n")
          .forEach((line, i) => {
            if (!isComment(line) && /x-tenant-id/i.test(line)) {
              offenders.push(`${relative(ROOT, file)}:${i + 1}: ${line.trim()}`);
            }
          });
      }
      expect(offenders).toEqual([]);
    });

    it("reads each key and secret from the environment without a literal fallback", () => {
      const offenders = [];
      for (const file of sourceFiles(join(exampleDir, "src"))) {
        readFileSync(file, "utf8")
          .split("\n")
          .forEach((line, i) => {
            if (!isComment(line) && /process\.env\.\w*(KEY|SECRET)\w*\s*(\?\?|\|\|)/.test(line)) {
              offenders.push(`${relative(ROOT, file)}:${i + 1}: ${line.trim()}`);
            }
          });
      }
      expect(offenders).toEqual([]);
    });

    it("has a tsconfig.json so its build script works", () => {
      expect(existsSync(join(exampleDir, "tsconfig.json"))).toBe(true);
    });

    it(
      "typechecks against the workspace packages",
      () => {
        const work = mkdtempSync(join(tmpdir(), `example-${name}-`));
        tempDirs.push(work);

        const stubs = Object.entries(OPTIONAL_THIRD_PARTY[name] ?? {}).filter(([m]) => !isInstalled(m));
        const stubFile = join(work, "stubs.d.ts");
        writeFileSync(stubFile, stubs.map(([m, body]) => `declare module "${m}" {${body}\n}`).join("\n") + "\n");

        const paths = Object.fromEntries(
          WORKSPACE_PACKAGES.map((p) => [`@stratum-hq/${p}`, [join(ROOT, "packages", p, "src", "index.ts")]]),
        );
        const config = {
          extends: join(exampleDir, "tsconfig.json"),
          compilerOptions: {
            noEmit: true,
            rootDir: ROOT,
            incremental: false,
            paths,
            // The config file lives in a temp directory, so point the automatic
            // @types lookup back at the root install.
            typeRoots: [join(ROOT, "node_modules", "@types")],
          },
          include: [join(exampleDir, "src", "**", "*"), stubFile],
        };
        const configFile = join(work, "tsconfig.json");
        writeFileSync(configFile, JSON.stringify(config, null, 2));

        let output = "";
        let status = 0;
        try {
          execFileSync(process.execPath, [TSC, "-p", configFile], { encoding: "utf8", stdio: "pipe" });
        } catch (err) {
          status = err.status ?? 1;
          output = `${err.stdout ?? ""}${err.stderr ?? ""}`;
        }
        expect(output).toBe("");
        expect(status).toBe(0);
      },
      180_000,
    );
  });
});

// The library reads its migration files from its own directory, and
// db-adapters imports the optional peer drizzle-orm. A Next.js bundle breaks
// both, so the three packages stay outside the bundle.
describe("the Next.js example", () => {
  const exampleDir = join(EXAMPLES_DIR, "with-nextjs");

  it("keeps the Stratum server packages outside the Next.js bundle", async () => {
    const { default: config } = await import(pathToFileURL(join(exampleDir, "next.config.mjs")).href);
    expect(config.serverExternalPackages).toEqual([
      "@stratum-hq/lib",
      "@stratum-hq/db-adapters",
      "@stratum-hq/sdk",
    ]);
  });

  it("has a root layout, which next build needs", () => {
    expect(existsSync(join(exampleDir, "src", "app", "layout.tsx"))).toBe(true);
  });
});

describe("tenant creation in the framework examples", () => {
  /** Return the parent_id value of each createTenant({ ... }) call, or null when it has none. */
  function createTenantParents(source) {
    return [...source.matchAll(/createTenant\(\{([^}]*)\}\)/g)].map(
      (match) => match[1].match(/parent_id:\s*([^,\n]+)/)?.[1]?.trim() ?? null,
    );
  }

  const calls = FRAMEWORK_EXAMPLES.flatMap((name) =>
    sourceFiles(join(EXAMPLES_DIR, name, "src")).flatMap((file) =>
      createTenantParents(readFileSync(file, "utf8")).map((parent) => ({ file: relative(ROOT, file), parent })),
    ),
  );

  it("finds at least one createTenant call to check", () => {
    expect(calls.length).toBeGreaterThan(0);
  });

  // The verified caller's tenant is the only parent that the request proves it
  // belongs to. A parent_id from the request body, or no parent, has no such proof.
  it("creates each tenant under the tenant of the verified caller", () => {
    const offenders = calls
      .filter(({ parent }) => !parent || /\bbody\b|\bparent_id\b|\bnull\b/.test(parent))
      .map(({ file, parent }) => `${file}: parent_id: ${parent}`);
    expect(offenders).toEqual([]);
  });
});

// The type check above reads the example, not the guide. Equal text makes it
// cover the code of the guide too.
describe("the Better Auth guide", () => {
  const exampleDir = join(EXAMPLES_DIR, "with-better-auth");
  const guide = () =>
    readFileSync(join(ROOT, "website", "src", "content", "docs", "guides", "better-auth.mdx"), "utf8");

  it("shows each source file of the example without a change", () => {
    const shown = new Map(
      [...guide().matchAll(/^```\w+ title="([^"]+)"\n([\s\S]*?)^```$/gm)].map((m) => [m[1], m[2]]),
    );
    const files = [join(exampleDir, "setup.sql"), ...sourceFiles(join(exampleDir, "src"))];
    expect([...shown.keys()].sort()).toEqual(files.map((f) => relative(exampleDir, f)).sort());
    for (const [name, code] of shown) expect(code, name).toBe(readFileSync(join(exampleDir, name), "utf8"));
  });

  it("names the Better Auth version that the type check uses", () => {
    const root = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
    const example = JSON.parse(readFileSync(join(exampleDir, "package.json"), "utf8"));
    const version = root.devDependencies["better-auth"];
    expect(example.dependencies["better-auth"]).toBe(version);
    expect(guide()).toContain(`Better Auth ${version}`);
  });
});
