// Each name that 2.0 removed must fail the type check. A name that comes back
// makes its @ts-expect-error unused, and that also fails the check.
// `npm run typecheck` compiles this file through tsconfig.types.json. It never runs.

import type { StratumClient } from "@stratum-hq/sdk";

declare const client: StratumClient;

// @ts-expect-error 2.0 removed deleteTenant.
export const removed = client.deleteTenant;
