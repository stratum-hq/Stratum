// A reader copies a sample, and a tool writes a project. Each `Stratum` that
// they construct needs `adminPool`, because 2.0 throws without it. This test
// reads the text of the samples and the output of the generators.

import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createProject } from "../../packages/create/src/index.ts";
import { createPresetProject } from "../../packages/create/src/preset-project.ts";
import { formatPresetString, ormsFor, VALID_COMBINATIONS } from "../../packages/create/src/matrix.ts";
import { init } from "../../packages/cli/src/commands/init.ts";
import { scaffold } from "../../packages/cli/src/commands/scaffold.ts";

// `stratum init` asks questions. The answers select the direct library.
const answers = vi.hoisted(() => ({ framework: 0 }));
vi.mock("../../packages/cli/src/utils/prompt.ts", () => ({
  confirm: async () => true,
  select: async (question) => (question.includes("framework") ? answers.framework : 0),
  ask: async () => "",
  closePrompt: () => {},
}));

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

/** The directories and files of the repository that show code to a reader. */
const SHOWN = ["examples", "website", "landing", "docker", "docs", "README.md", "packages/*/README.md"];
const CODE_FILE = /\.(md|mdx|astro|html|ts|tsx|js|mjs|cjs)$/;

/** Files that can construct `Stratum` without `adminPool`, each with the reason. */
const ALLOWED = [
  { path: /^landing\/src\/content\/blog\//, reason: "A blog post shows the release of its date." },
  { path: /^docs\/specs\//, reason: "A spec describes the change, and can quote the 1.x state." },
  { path: /(^|\/)CHANGELOG\.md$/, reason: "A changelog is history." },
];

/** Return the text of a call argument list, from the character after its "(". */
function argumentsAt(code, start) {
  let depth = 1;
  for (let i = start; i < code.length; i++) {
    if ("([{".includes(code[i])) depth += 1;
    else if (")]}".includes(code[i]) && --depth === 0) return code.slice(start, i);
  }
  return code.slice(start);
}

/** Report whether an object literal has its own property `adminPool`. */
function hasAdminPool(literal) {
  let depth = 0;
  let own = "";
  for (const char of literal) {
    if (char === "}" || char === ")" || char === "]") depth -= 1;
    if (depth <= 1) own += char;
    if (char === "{" || char === "(" || char === "[") depth += 1;
  }
  return /[{,]\s*adminPool\s*(?:[,}]|:(?!\s*(?:undefined|null)\b))/.test(own);
}

/** Report whether the options of a construction, as written, contain `adminPool`. */
function passes(args, code) {
  const options = args.trim();
  if (options.startsWith("{")) return hasAdminPool(options);
  const name = options.match(/^[A-Za-z_$][\w$]*/)?.[0];
  if (!name) return false;
  const declared = new RegExp(`\\b(?:const|let|var)\\s+${name}\\b[^=;]*=\\s*(?=\\{)`).exec(code);
  if (!declared) return false;
  const open = declared.index + declared[0].length;
  return hasAdminPool(`{${argumentsAt(code, open + 1)}}`);
}

/**
 * A string on one line, or a comment. The search reads strings only to step
 * over them, so that `'src/*'` does not start a comment.
 */
const STRING_OR_COMMENT =
  /("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\\n])*`)|\/\*[\s\S]*?\*\/|(?<![:\\])\/\/.*/g;

/**
 * Find each construction of `Stratum` in one piece of code.
 *
 * @param source - The code.
 * @param mention - True for inline code of prose, where `new Stratum()` names
 *   the constructor and constructs nothing.
 * @returns One entry for each construction: the line and whether it has `adminPool`.
 */
function constructions(source, mention = false) {
  // Comments go, so that a commented word cannot satisfy the check.
  const code = source.replace(STRING_OR_COMMENT, (match, string) => string ?? match.replace(/[^\n]/g, " "));
  const names = ["Stratum", ...[...code.matchAll(/\bStratum\s+as\s+([A-Za-z_$][\w$]*)/g)].map((m) => m[1])];
  const found = [];
  const add = (index, ok) => found.push({ line: code.slice(0, index).split("\n").length, ok });

  const call = new RegExp(`\\bnew\\s+(?:[\\w$]+\\.)?(?:${names.join("|")})\\s*(?:<[^()]*>\\s*)?\\(`, "g");
  for (const match of code.matchAll(call)) {
    const args = argumentsAt(code, match.index + match[0].length);
    if (mention && args.trim() === "") continue;
    add(match.index, passes(args, code));
  }

  const subclass = new RegExp(`\\bclass\\s+(?:[\\w$]+\\s*(?:<[^{;()]*>\\s*)?)?extends\\s+(?:[\\w$]+\\.)?(?:${names.join("|")})\\b`, "g");
  for (const match of code.matchAll(subclass)) {
    const own = /\bsuper\s*\(/g;
    own.lastIndex = match.index;
    const superCall = own.exec(code);
    add(match.index, Boolean(superCall) && passes(argumentsAt(code, superCall.index + superCall[0].length), code));
  }
  return found;
}

/** The named HTML entities that stand for a character of code. */
const ENTITIES = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'", lbrace: "{", rbrace: "}", lcub: "{", rcub: "}" };

/** Remove the markup of a highlighted sample, so that the code reads as written. */
function plainText(markup) {
  return markup
    .replace(/<\/?(?:span|b|i|em|strong|pre|code)\b[^>]*>/g, "")
    .replace(/&(?:#x([0-9a-f]+)|#(\d+)|([a-z]+));/gi, (entity, hex, decimal, name) => {
      if (name) return ENTITIES[name] ?? entity;
      return String.fromCodePoint(parseInt(hex ?? decimal, hex ? 16 : 10));
    });
}

/**
 * Find each construction in one file, with the line in the file. Every file is
 * read without markup, because a .ts file can hold a highlighted sample.
 */
function constructionsInFile(name, source) {
  const text = plainText(source);
  if (!/\.mdx?$/.test(name)) return constructions(text);

  const found = [];
  const add = (code, linesBefore, mention) => {
    for (const hit of constructions(code, mention)) found.push({ ...hit, line: linesBefore + hit.line });
  };
  const lineOf = (within, index) => within.slice(0, index).split("\n").length;
  const unquoted = text.replace(/^[ \t]*(?:>[ \t]?)+/gm, "");
  const fence = /^[ \t]*(`{3,}|~{3,})[^\n]*\n([\s\S]*?)^[ \t]*\1[`~]*[ \t]*$/gm;
  const prose = unquoted.replace(fence, (block, _marks, code, index) => {
    add(code, lineOf(unquoted, index));
    return block.replace(/[^\n]/g, "");
  });
  const rest = prose.replace(/`([^`\n]+)`/g, (span, code, index) => {
    add(code, lineOf(prose, index) - 1, true);
    return "";
  });
  // An indented code block: lines with four spaces or a tab, and blank lines.
  for (const block of rest.matchAll(/(?:^(?: {4}|\t).*\n?|^[ \t]*\n)+/gm)) {
    add(block[0], lineOf(rest, block.index) - 1, true);
  }
  return found;
}

/** Return every file below a directory. */
function filesBelow(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? filesBelow(path) : [path];
  });
}

/** Return the number of constructions and each one without `adminPool`, as "file:line". */
function check(files) {
  let count = 0;
  const offenders = [];
  for (const [name, path] of files) {
    for (const hit of constructionsInFile(name, readFileSync(path, "utf8"))) {
      count += 1;
      if (!hit.ok) offenders.push(`${name}:${hit.line}`);
    }
  }
  return { count, offenders };
}

describe("the search for a construction of Stratum", () => {
  it.each([
    ["one line", "new Stratum({ pool })"],
    ["several lines", "new Stratum({\n  pool: new Pool(),\n  autoMigrate: true,\n})"],
    ["options in a variable", "const options = { pool };\nconst s = new Stratum(options);"],
    ["a namespace", "new lib.Stratum({ pool })"],
    ["an alias", 'import { Stratum as Core } from "@stratum-hq/lib";\nnew Core({ pool })'],
    ["a subclass", "class App extends Stratum {\n  constructor(pool) { super({ pool }); }\n}"],
    ["a comment that names adminPool", "new Stratum({ pool /* adminPool */ })"],
    ["adminPool as a value only", "new Stratum({ pool: adminPool })"],
    ["adminPool set to undefined", "new Stratum({ adminPool: undefined, pool })"],
    ["adminPool set to null", "new Stratum({ adminPool: null, pool })"],
    ["a construction with type arguments", "new Stratum<Map<string, number>>({ pool })"],
    ["a class expression", "const App = class extends Stratum {\n  constructor(pool) { super({ pool }); }\n};"],
    ["a construction after a string with //", "const a = 'see //'; new Stratum({ pool });"],
    ["a construction after a string with /*", "const a = 'src/*';\nnew Stratum({ pool });\n/* end */"],
  ])("reports %s without adminPool", (_label, code) => {
    expect(constructions(code).map((hit) => hit.ok)).toEqual([false]);
  });

  it.each([
    ["a shorthand property", "new Stratum({ adminPool, pool })"],
    ["a property after a nested call", "new Stratum({\n  pool: new Pool({ max: 1 }),\n  adminPool: new Pool(),\n})"],
    ["options in a variable", "const options = { adminPool, pool };\nnew Stratum(options);"],
    ["a subclass", "class App extends Stratum {\n  constructor(a, p) { super({ adminPool: a, pool: p }); }\n}"],
  ])("accepts %s with adminPool", (_label, code) => {
    expect(constructions(code).map((hit) => hit.ok)).toEqual([true]);
  });

  it("reads a highlighted sample as code", () => {
    const sample = '<span class="kw">new</span> <span class="fn">Stratum</span>(&#123; pool &#125;);';
    expect(constructionsInFile("a.astro", sample).map((hit) => hit.ok)).toEqual([false]);
  });

  it("reads a highlighted sample in a TypeScript file", () => {
    const sample = 'const data = { code: `<span class="kw">new</span> <span class="fn">Stratum</span>(&#x7b; pool &#125;);` };';
    expect(constructionsInFile("a.ts", sample).map((hit) => hit.ok)).toEqual([false]);
  });

  it.each([
    ["a code block in a blockquote", "> ```ts\n> const s = new Stratum({\n>   pool,\n> });\n> ```\n"],
    ["an indented code block", "Text.\n\n    const s = new Stratum({\n      pool,\n    });\n"],
  ])("reads %s", (_label, doc) => {
    expect(constructionsInFile("a.md", doc)).toEqual([{ line: 2 + Number(doc.startsWith("Text")), ok: false }]);
  });

  it("reads fenced code and inline code of a document, and skips a name in prose", () => {
    const doc = "`new Stratum()` throws.\n\n```ts\nnew Stratum({ pool });\n```\n\nUse `new Stratum({ pool })`.\n";
    expect(constructionsInFile("a.md", doc)).toEqual([
      { line: 4, ok: false },
      { line: 7, ok: false },
    ]);
  });
});

describe("the samples of the repository", () => {
  const tracked = execFileSync("git", ["ls-files", "-z", "--", ...SHOWN], { cwd: ROOT, encoding: "utf8" })
    .split("\0")
    .filter((name) => CODE_FILE.test(name) && !ALLOWED.some((entry) => entry.path.test(name)))
    .map((name) => [name, join(ROOT, name)]);

  it("construct Stratum only with adminPool", () => {
    expect(check(tracked).offenders).toEqual([]);
  });

  // A search that reads nothing passes, so each area must give a construction.
  it.each(["examples/", "website/", "landing/", "docs/", "README.md", "packages/"])(
    "include a construction below %s",
    (area) => {
      expect(check(tracked.filter(([name]) => name.startsWith(area))).count).toBeGreaterThan(0);
    },
  );
});

describe("the generated files", () => {
  const work = mkdtempSync(join(tmpdir(), "two-logins-"));
  const cli = join(work, "cli");
  const create = join(work, "create");

  beforeAll(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});

    for (const template of ["express", "fastify", "nextjs", "react", "prisma", "docker", "env"]) {
      await scaffold([template], { out: join(cli, `scaffold-${template}`) });
    }
    // The six frameworks that `stratum init` offers.
    for (let framework = 0; framework < 6; framework++) {
      answers.framework = framework;
      await init({ out: join(cli, `init-${framework}`) });
    }

    for (const template of ["express", "fastify", "nextjs"]) {
      createProject("app", template, join(create, template), true);
    }
    for (const [database, config] of Object.entries(VALID_COMBINATIONS)) {
      for (const strategy of config.strategies) {
        for (const orm of ormsFor(database, strategy)) {
          for (const framework of config.frameworks) {
            const preset = { database, strategy, orm, framework };
            createPresetProject("app", preset, join(create, formatPresetString(preset)), true);
          }
        }
      }
    }
  }, 120_000);

  afterAll(() => {
    vi.restoreAllMocks();
    rmSync(work, { recursive: true, force: true });
  });

  it.each([
    ["the CLI", cli],
    ["@stratum-hq/create", create],
  ])("of %s construct Stratum only with adminPool", (_label, dir) => {
    const files = filesBelow(dir).map((path) => [relative(dir, path), path]);
    const result = check(files.filter(([name]) => CODE_FILE.test(name)));
    expect(result.count).toBeGreaterThan(0);
    expect(result.offenders).toEqual([]);
  });
});
