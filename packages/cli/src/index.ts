#!/usr/bin/env node

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { warnUnsupportedNode } from "@stratum-hq/core";
import { parseArgs } from "./utils/args.js";
import { printHelp } from "./commands/help.js";
import { init } from "./commands/init.js";
import { migrate } from "./commands/migrate.js";
import { health } from "./commands/health.js";
import { generateApiKey } from "./commands/generate.js";
import { scaffold } from "./commands/scaffold.js";
import { doctor } from "./commands/doctor.js";
import { scan } from "./commands/scan.js";
import { playground } from "./commands/playground.js";
import { db } from "./commands/db.js";
import { closePrompt } from "./utils/prompt.js";

function getVersion(): string {
  // package.json sits one level up from the compiled dist/index.js at runtime.
  const pkg = JSON.parse(
    readFileSync(join(__dirname, "..", "package.json"), "utf8"),
  ) as { version: string };
  return pkg.version;
}

async function main(): Promise<void> {
  // The warning goes to stderr, because callers parse stdout.
  warnUnsupportedNode();
  const argv = process.argv.slice(2);

  // Handle top-level flags before parsing
  if (argv.includes("--version") || argv.includes("-v")) {
    console.log(`@stratum-hq/cli v${getVersion()}`);
    return;
  }
  if (argv.length === 0 || argv.includes("--help") || argv.includes("-h")) {
    printHelp();
    return;
  }

  const { command, args, flags } = parseArgs(argv);

  try {
    switch (command) {
      case "init":
        await init(flags);
        break;
      case "migrate":
        await migrate(args, flags);
        break;
      case "health":
        await health(flags);
        break;
      case "generate":
        if (args[0] === "api-key") {
          await generateApiKey(flags);
        } else {
          console.error(`Unknown generate target: ${args[0]}`);
          console.error('Usage: stratum generate api-key [--name <name>]');
          process.exit(1);
        }
        break;
      case "scaffold":
        await scaffold(args, flags);
        break;
      case "doctor":
        await doctor(flags);
        break;
      case "scan":
        await scan(args, flags);
        break;
      case "playground":
        await playground(flags);
        break;
      case "db":
        await db(args, flags);
        break;
      case "help":
      case "--help":
      case "-h":
        printHelp();
        break;
      case "version":
      case "--version":
      case "-v":
        console.log(`@stratum-hq/cli v${getVersion()}`);
        break;
      default:
        if (command) {
          console.error(`Unknown command: ${command}`);
          console.error('Run "stratum help" for usage.');
        } else {
          printHelp();
        }
        process.exit(command ? 1 : 0);
    }
  } catch (err) {
    closePrompt();
    // A refused connection to every address of a host is an AggregateError
    // with an empty message; its code still says what happened.
    const code = (err as { code?: unknown } | null)?.code;
    const message =
      (err instanceof Error && err.message) || (typeof code === "string" ? code : "") || String(err);
    console.error(`\n  Error: ${message}\n`);
    process.exit(1);
  }
  closePrompt();
}

main();
