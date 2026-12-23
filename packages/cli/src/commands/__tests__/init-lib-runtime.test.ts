import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from "vitest";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { createRequire } from "node:module";
import ts from "typescript";
import { init } from "../init.js";
import { select, confirm } from "../../utils/prompt.js";

vi.mock("../../utils/prompt.js", () => ({ select: vi.fn(), confirm: vi.fn(), ask: vi.fn() }));

const APP_URL = "postgres://stratum_app@localhost/stratum";
const ADMIN_URL = "postgres://stratum_admin@localhost/stratum";

let detectDir: string;
let outDir: string;

beforeEach(() => {
  detectDir = fs.mkdtempSync(path.join(os.tmpdir(), "stratum-cli-lib-detect-"));
  outDir = fs.mkdtempSync(path.join(os.tmpdir(), "stratum-cli-lib-out-"));
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(process, "cwd").mockReturnValue(detectDir);
  vi.stubEnv("STRATUM_API_KEY_HMAC_SECRET", "h".repeat(32));
});

afterEach(() => {
  fs.rmSync(detectDir, { recursive: true, force: true });
  fs.rmSync(outDir, { recursive: true, force: true });
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

/**
 * Run one generated module with a stub `pg` and the built `@stratum-hq/lib`.
 *
 * @returns The connection strings of the pools that the module made.
 */
function run(file: string, env: Record<string, string>): string[] {
  const urls: string[] = [];
  class Pool {
    constructor(options: { connectionString: string }) {
      urls.push(options.connectionString);
    }
    on(): void {}
    end(): void {}
  }
  const nodeRequire = createRequire(import.meta.url);
  const stubs: Record<string, unknown> = {
    pg: { Pool },
    jsonwebtoken: {},
    "./stratum.config": { stratumConfig: { databaseUrl: APP_URL, tenant: { jwtClaimPath: "tenant_id" } } },
  };
  const { outputText } = ts.transpileModule(fs.readFileSync(path.join(outDir, file), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  });
  const mod = { exports: {} };
  new Function("require", "module", "exports", "process", outputText)(
    (id: string) => stubs[id] ?? nodeRequire(id),
    mod,
    mod.exports,
    { env: { JWT_SECRET: "j".repeat(32), DATABASE_URL: APP_URL, ...env }, on: () => undefined },
  );
  return urls;
}

describe.each([
  ["Express", 0, "stratum-middleware.ts"],
  ["Fastify", 1, "stratum-plugin.ts"],
  ["Next.js", 2, "lib/stratum.ts"],
  ["another framework", 5, "stratum-setup.ts"],
])("the direct library module for %s", (_name, framework, file) => {
  beforeEach(async () => {
    (select as Mock).mockResolvedValueOnce(framework).mockResolvedValueOnce(0).mockResolvedValueOnce(0);
    (confirm as Mock).mockResolvedValue(true);
    await init({ out: outDir });
  });

  it("uses the admin login and emits no deprecation warning", () => {
    delete (globalThis as Record<symbol, unknown>)[Symbol.for("stratum.emitted-warnings")];
    const emitWarning = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);

    expect(run(file, { DATABASE_ADMIN_URL: ADMIN_URL })).toEqual([APP_URL, ADMIN_URL]);

    // The Node.js version warning comes from the runtime of the test, not from the code.
    const codes = emitWarning.mock.calls.map((call) => (call[1] as unknown as { code: string }).code);
    expect(codes.filter((code) => code !== "STRATUM_NODE_VERSION")).toEqual([]);
  });

  it("stops with an error that names DATABASE_ADMIN_URL when it is not set", () => {
    expect(() => run(file, {})).toThrow("DATABASE_ADMIN_URL must be set");
  });
});
