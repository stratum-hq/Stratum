// A reader copies the code of the guide for the tenant by host into an application.
// The website build does not type-check that code, so this test does.

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const GUIDE = join(ROOT, "website", "src", "content", "docs", "guides", "tenant-by-host.mdx");
const TSC = join(ROOT, "node_modules", "typescript", "bin", "tsc");

// The samples import "./app.js" or "@/lib/app", which stand for the code of the application.
const APP_MODULE = `
import type { Stratum } from "@stratum-hq/lib";

export declare const stratum: Stratum;
export declare const tokens: {
  save(tenantId: string, domain: string, token: string): Promise<void>;
  find(tenantId: string, domain: string): Promise<string | null>;
  delete(tenantId: string, domain: string): Promise<void>;
};
export declare function sessionUserId(request: unknown): Promise<string | null>;
export declare function isMember(userId: string, tenantId: string): Promise<boolean>;
`;

// The directory is below node_modules, so that the samples find express, hono and NestJS.
const CACHE = join(ROOT, "node_modules", ".cache");
mkdirSync(CACHE, { recursive: true });
const work = mkdtempSync(join(CACHE, "guide-samples-"));

afterAll(() => rmSync(work, { recursive: true, force: true }));

describe("guide for the tenant by host", () => {
  it(
    "type-checks each TypeScript sample against the workspace packages",
    () => {
      const guide = readFileSync(GUIDE, "utf8");
      const samples = [...guide.matchAll(/^```(?:ts|typescript)\n([\s\S]*?)^```$/gm)];
      // An empty list makes this check pass without reading any code.
      expect(samples.length).toBeGreaterThan(0);

      writeFileSync(join(work, "app.ts"), APP_MODULE);
      const files = samples.map((sample) => {
        // The file name gives the line of the sample in the guide.
        const file = join(work, `line-${guide.slice(0, sample.index).split("\n").length}.ts`);
        writeFileSync(file, `${sample[1]}export {};\n`);
        return file;
      });

      const paths = Object.fromEntries(
        ["core", "lib", "sdk"].map((p) => [`@stratum-hq/${p}`, [join(ROOT, "packages", p, "src", "index.ts")]]),
      );
      paths["@/lib/app"] = [join(work, "app.ts")];
      const config = {
        compilerOptions: {
          target: "ES2022",
          module: "ESNext",
          moduleResolution: "Bundler",
          strict: true,
          noEmit: true,
          skipLibCheck: true,
          experimentalDecorators: true,
          types: ["node"],
          typeRoots: [join(ROOT, "node_modules", "@types")],
          paths,
        },
        files,
      };
      writeFileSync(join(work, "tsconfig.json"), JSON.stringify(config));

      let output = "";
      try {
        execFileSync(process.execPath, [TSC, "-p", work], { encoding: "utf8", stdio: "pipe" });
      } catch (err) {
        output = `${err.stdout ?? ""}${err.stderr ?? ""}` || String(err);
      }
      expect(output).toBe("");
    },
    180_000,
  );
});
