import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import type { Model, ModelStatic, Sequelize, Transaction } from "sequelize";

/**
 * Loads the Sequelize code of the migration guide. The guide is the only source
 * of the code, so a change of the guide changes what the tests run.
 */

const GUIDE = fileURLToPath(
  new URL("../../../../website/src/content/docs/guides/v2-migration.mdx", import.meta.url),
);
// Inside the package, so that the code resolves `sequelize` as an application does.
const PACKAGE = fileURLToPath(new URL("../../", import.meta.url));
const FILES = ["tenant-scope.ts", "notes.ts"];

export interface SequelizeGuide {
  withTenantScope<T>(
    sequelize: Sequelize,
    tenantId: string,
    fn: (transaction: Transaction) => Promise<T>,
  ): Promise<T>;
  addNote(
    sequelize: Sequelize,
    Note: ModelStatic<Model>,
    tenantId: string,
    body: string,
  ): Promise<{ notes: Model[]; count: number }>;
}

/** Return the code block of the guide that has the title `title`. */
function block(title: string): string {
  const found = new RegExp(`^\`\`\`ts title="${title}"\\n([\\s\\S]*?)^\`\`\`$`, "m").exec(
    fs.readFileSync(GUIDE, "utf8"),
  );
  if (!found) throw new Error(`The guide has no code block ${title}`);
  return found[1];
}

/** Return the functions of the guide. It fails when the code of the guide does not type check. */
export async function loadSequelizeGuide(): Promise<SequelizeGuide> {
  const dir = fs.mkdtempSync(path.join(PACKAGE, ".sequelize-guide-"));
  try {
    const files = FILES.map((name) => path.join(dir, name));
    FILES.forEach((name, i) => fs.writeFileSync(files[i], block(name)));
    const program = ts.createProgram(files, {
      strict: true,
      noEmit: true,
      skipLibCheck: true,
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
    });
    const errors = ts.getPreEmitDiagnostics(program).map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n"));
    if (errors.length > 0) throw new Error(`The guide code does not type check:\n${errors.join("\n")}`);
    const [scope, notes] = await Promise.all(files.map((file) => import(/* @vite-ignore */ file)));
    return { withTenantScope: scope.withTenantScope, addNote: notes.addNote };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
