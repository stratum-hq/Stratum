export interface ParsedArgs {
  command: string;
  args: string[];
  flags: Record<string, string | boolean>;
}

export function parseArgs(argv: string[]): ParsedArgs {
  const flags: Record<string, string | boolean> = {};
  const positional: string[] = [];

  let i = 0;
  while (i < argv.length) {
    const arg = argv[i];
    const equals = arg.indexOf("=");
    if (arg.startsWith("--") && equals !== -1) {
      // --flag=value. Everything after the first "=" is the value.
      const value = arg.slice(equals + 1);
      flags[arg.slice(2, equals)] = value === "true" ? true : value === "false" ? false : value;
      i += 1;
    } else if (arg.startsWith("--")) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      // The next token is the value unless it is another flag, long or short.
      if (next && !next.startsWith("--") && !/^-[a-zA-Z]$/.test(next)) {
        flags[key] = next;
        i += 2;
      } else {
        flags[key] = true;
        i += 1;
      }
    } else if (arg.startsWith("-") && arg.length === 2) {
      const key = arg.slice(1);
      const next = argv[i + 1];
      if (next && !next.startsWith("-")) {
        flags[key] = next;
        i += 2;
      } else {
        flags[key] = true;
        i += 1;
      }
    } else {
      positional.push(arg);
      i += 1;
    }
  }

  return {
    command: positional[0] || "",
    args: positional.slice(1),
    flags,
  };
}
