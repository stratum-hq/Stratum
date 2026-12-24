import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from "vitest";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { init } from "../init.js";
import { select, confirm } from "../../utils/prompt.js";
import { expectEnvSecrets } from "./env-assertions.js";

vi.mock("../../utils/prompt.js", () => ({
  select: vi.fn(),
  confirm: vi.fn(),
  ask: vi.fn(),
}));

describe("init", () => {
  let detectDir: string; // process.cwd() used for framework/orm/react detection
  let outDir: string; // where generated files are written (--out)
  let logSpy: ReturnType<typeof vi.spyOn>;
  let cwdSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    detectDir = fs.mkdtempSync(path.join(os.tmpdir(), "stratum-cli-init-detect-"));
    outDir = fs.mkdtempSync(path.join(os.tmpdir(), "stratum-cli-init-out-"));
    logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    cwdSpy = vi.spyOn(process, "cwd").mockReturnValue(detectDir);
  });

  afterEach(() => {
    fs.rmSync(detectDir, { recursive: true, force: true });
    fs.rmSync(outDir, { recursive: true, force: true });
    logSpy.mockRestore();
    cwdSpy.mockRestore();
  });

  const read = (rel: string) => fs.readFileSync(path.join(outDir, rel), "utf8");
  const exists = (rel: string) => fs.existsSync(path.join(outDir, rel));
  const output = () => logSpy.mock.calls.flat().join("\n");

  // `next build` fails on the generated lib/stratum.ts without this setting.
  const NEXTJS_SETTING =
    'serverExternalPackages: ["@stratum-hq/lib", "@stratum-hq/db-adapters", "@stratum-hq/sdk"]';

  /** Run init with the given answers to the framework and integration questions. */
  async function initWith(framework: number, integration: number): Promise<void> {
    (select as Mock)
      .mockResolvedValueOnce(framework)
      .mockResolvedValueOnce(integration)
      .mockResolvedValueOnce(0); // database: pg
    (confirm as Mock).mockResolvedValue(true);
    await init({ out: outDir });
  }

  it("tells a Next.js project with the direct library to set serverExternalPackages", async () => {
    await initWith(2, 0); // Next.js, lib

    expect(output()).toContain(NEXTJS_SETTING);
    expect(output()).toContain("https://docs.stratum-hq.org/packages/lib/#nextjs");
    expect(output()).toContain("3. Add this to the next.config file");
    expect(output()).toContain("Next.js does not read .env.stratum");
    expect(output()).toContain("4. Check the generated files");
    expect(fs.readdirSync(outDir).filter((f) => f.startsWith("next.config"))).toEqual([]);
  });

  it.each([
    ["Next.js with the SDK", 2, 1],
    ["Express with the direct library", 0, 0],
  ])("prints no next.config step for %s", async (_name, framework, integration) => {
    await initWith(framework, integration);

    expect(output()).not.toContain("serverExternalPackages");
    expect(output()).toContain("3. Check the generated files");
  });

  it("generates express + direct-library files from interactive answers", async () => {
    // no package.json in detectDir -> nothing detected, so all three selects run
    (select as Mock)
      .mockResolvedValueOnce(0) // framework: Express
      .mockResolvedValueOnce(0) // integration: lib
      .mockResolvedValueOnce(0); // database: pg
    (confirm as Mock).mockResolvedValue(true); // generate scaffolding

    await init({ out: outDir });

    expect(exists(".env.stratum")).toBe(true);
    expect(exists("stratum.config.ts")).toBe(true);
    expect(exists("stratum-middleware.ts")).toBe(true);
    expect(exists("stratum-db.ts")).toBe(true);
    expect(read("stratum.config.ts")).toContain('integration: "lib"');
    expect(read("stratum-middleware.ts")).toContain("@stratum-hq/lib");
    expect(read("stratum-db.ts")).toContain("createTenantPool");
    expect(read(".env.stratum")).toMatch(/JWT_SECRET=.+/);
  });

  it("generates Next.js + SDK files when those answers are chosen", async () => {
    (select as Mock)
      .mockResolvedValueOnce(2) // framework: Next.js
      .mockResolvedValueOnce(1) // integration: sdk
      .mockResolvedValueOnce(0); // database: pg
    (confirm as Mock).mockResolvedValue(true);

    await init({ out: outDir });

    expect(exists("middleware.ts")).toBe(true);
    expect(exists("lib/stratum.ts")).toBe(true);
    expect(read("lib/stratum.ts")).toContain("StratumClient");
    expect(read("stratum.config.ts")).toContain('integration: "sdk"');
  });

  it("writes the Next.js middleware and Stratum API route into src when the app lives in src/app", async () => {
    fs.mkdirSync(path.join(outDir, "src", "app"), { recursive: true });
    fs.writeFileSync(
      path.join(detectDir, "package.json"),
      JSON.stringify({ dependencies: { next: "*", pg: "*", react: "*" } }),
      "utf8",
    );
    (select as Mock).mockResolvedValueOnce(1); // integration: sdk
    (confirm as Mock).mockResolvedValue(true);

    await init({ out: outDir });

    expect(exists("src/middleware.ts")).toBe(true);
    expect(exists("src/app/api/stratum/[...path]/route.ts")).toBe(true);
    expect(exists("middleware.ts")).toBe(false);
    expect(exists("app")).toBe(false);
  });

  it("uses the detected framework, ORM and React from an existing package.json", async () => {
    fs.writeFileSync(
      path.join(detectDir, "package.json"),
      JSON.stringify({ dependencies: { express: "*", pg: "*", react: "*" } }),
      "utf8",
    );
    // framework + orm are detected, so only the integration-path select runs
    (select as Mock).mockResolvedValueOnce(0); // integration: lib
    (confirm as Mock).mockResolvedValue(true); // "Use express?" + "Generate scaffolding?"

    await init({ out: outDir });

    expect(output()).toContain("Detected framework: express");
    expect(output()).toContain("Detected React");
    // React scaffolding is emitted because react was detected
    expect(exists("stratum-provider.tsx")).toBe(true);
    expect(exists("tenant-guard.tsx")).toBe(true);
    expect(exists("use-tenant.ts")).toBe(true);
  });

  it("generates a Prisma 7 client and names version 7 in each install command", async () => {
    fs.writeFileSync(
      path.join(detectDir, "package.json"),
      JSON.stringify({ dependencies: { express: "*", "@prisma/client": "*" } }),
      "utf8",
    );
    (select as Mock).mockResolvedValueOnce(0); // integration: lib
    (confirm as Mock).mockResolvedValue(true);

    await init({ out: outDir });

    expect(read("stratum-prisma.ts")).toContain("new PrismaClient({ adapter: new PrismaPg(");
    expect(output()).toContain("@prisma/client@7 @prisma/adapter-pg@7");
    expect(output()).toContain("npm install -D prisma@7");
  });

  /** Runs init on a project with these dependencies, with the direct library. */
  async function initOn(dependencies: Record<string, string>): Promise<void> {
    fs.writeFileSync(path.join(detectDir, "package.json"), JSON.stringify({ dependencies }));
    (select as Mock).mockResolvedValueOnce(0); // integration: lib
    (confirm as Mock).mockResolvedValue(true);
    await init({ out: outDir });
  }

  it("imports the Prisma client without .js in a Next.js project", async () => {
    await initOn({ next: "^16.0.0", "@prisma/client": "^7.0.0" });
    expect(read("stratum-prisma.ts")).toContain('from "./generated/prisma/client";');
  });

  it("imports the Prisma client with .js in an Express project", async () => {
    await initOn({ express: "*", "@prisma/client": "^7.0.0" });
    expect(read("stratum-prisma.ts")).toContain('from "./generated/prisma/client.js";');
  });

  it.each([
    ["^5.22.0", "https://docs.stratum-hq.org/guides/v2-migration/#prisma"],
    ["~6.1.0", "https://docs.stratum-hq.org/guides/v2-migration/#prisma"],
    ["8.0.0", "https://docs.stratum-hq.org/guides/prisma-rls/#prisma-8"],
  ])("links a page and names no Prisma package for Prisma %s", async (range, link) => {
    await initOn({ express: "*", "@prisma/client": range });
    expect(output()).toContain(link);
    expect(output()).not.toContain("prisma@7");
    expect(output()).not.toContain("@prisma/");
    expect(output()).toContain("@stratum-hq/db-adapters");
  });

  it("reads the Prisma major version of the prisma package too", async () => {
    await initOn({ express: "*", prisma: ">=6.0.0 <7" });
    expect(output()).toContain("https://docs.stratum-hq.org/guides/v2-migration/#prisma");
  });

  it("writes nothing when the user declines the final confirmation", async () => {
    (select as Mock)
      .mockResolvedValueOnce(0)
      .mockResolvedValueOnce(0)
      .mockResolvedValueOnce(0);
    (confirm as Mock).mockResolvedValue(false); // decline generation

    await init({ out: outDir });

    expect(output()).toContain("Cancelled");
    expect(fs.readdirSync(outDir)).toHaveLength(0);
  });

  it("offers a default for each choice, which Enter accepts", async () => {
    (select as Mock).mockImplementation((_q: string, _opts: string[], def?: number) => Promise.resolve(def));
    (confirm as Mock).mockResolvedValue(true);

    await init({ out: outDir });

    for (const call of (select as Mock).mock.calls) {
      expect(typeof call[2]).toBe("number");
    }
    expect((select as Mock).mock.calls).toHaveLength(3);
    // Defaults: framework Other / None, direct library, pg.
    expect(read("stratum.config.ts")).toContain('integration: "lib"');
    expect(exists("stratum-setup.ts")).toBe(true);
    expect(exists("stratum-db.ts")).toBe(true);
  });

  it("writes the encryption, salt and HMAC secrets and the admin login to .env.stratum", async () => {
    (select as Mock).mockResolvedValueOnce(0).mockResolvedValueOnce(0).mockResolvedValueOnce(0);
    (confirm as Mock).mockResolvedValue(true);

    await init({ out: outDir });

    expectEnvSecrets(read(".env.stratum"));
  });
});

