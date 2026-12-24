export { IsolationStrategy } from "./tenant.js";

/**
 * V1.2 adds DB_PER_TENANT to the supported strategies.
 */
export const SUPPORTED_ISOLATION_STRATEGIES = [
  "SHARED_RLS",
  "SCHEMA_PER_TENANT",
  "DB_PER_TENANT",
] as const;

export function isSupportedIsolationStrategy(strategy: string): boolean {
  return (SUPPORTED_ISOLATION_STRATEGIES as readonly string[]).includes(strategy);
}
