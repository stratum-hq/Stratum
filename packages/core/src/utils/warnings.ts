// The browser build of @stratum-hq/react uses this package. This file imports no
// Node.js module and reads `process` only through `globalThis`.

interface WarningProcess {
  emitWarning?: (message: string, options: { type: string; code: string }) => void;
  versions?: { node?: string };
}

// A global symbol, so that two copies of this module in one process share it.
const REGISTRY = Symbol.for("stratum.emitted-warnings");

function nodeProcess(): WarningProcess | undefined {
  return (globalThis as { process?: WarningProcess }).process;
}

/**
 * Emits one Node.js `DeprecationWarning` for each code in the life of a process.
 * It does nothing where `process.emitWarning` does not exist or throws.
 *
 * @param code A code that starts with `STRATUM_`, so that a user can filter it.
 * @param message The text of the warning. It must not contain a secret or a tenant ID.
 */
export function warnDeprecated(code: string, message: string): void {
  warnOnce("DeprecationWarning", code, message);
}

function warnOnce(type: "DeprecationWarning" | "Warning", code: string, message: string): void {
  const proc = nodeProcess();
  if (typeof proc?.emitWarning !== "function") return;
  const registry = globalThis as { [REGISTRY]?: Set<string> };
  const emitted = (registry[REGISTRY] ??= new Set<string>());
  if (emitted.has(code)) return;
  emitted.add(code);
  try {
    proc.emitWarning(message, { type, code });
  } catch {
    // Some edge sandboxes define emitWarning and throw from it. A warning must not fail the caller.
  }
}

/**
 * Emits one `Warning` when the Node.js version is below 22.12, the lowest
 * supported version. The type is not `DeprecationWarning`, so
 * `--no-deprecation` does not hide it.
 */
export function warnUnsupportedNode(): void {
  const version = nodeProcess()?.versions?.node;
  if (!version) return;
  const [major, minor] = version.split(".").map(Number);
  if (major > 22 || (major === 22 && minor >= 12)) return;
  warnOnce(
    "Warning",
    "STRATUM_NODE_VERSION",
    `Node.js ${version} is not supported. Stratum requires Node.js 22.12 or later.`,
  );
}
