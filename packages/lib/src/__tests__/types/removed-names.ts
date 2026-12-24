// Each name that 2.0 removed must fail the type check. A name that comes back
// makes its @ts-expect-error unused, and that also fails the check.
// `npm run typecheck` compiles this file through tsconfig.types.json. It never runs.

import type { Stratum } from "@stratum-hq/lib";

declare const stratum: Stratum;

// @ts-expect-error 2.0 removed deleteTenant.
export const removed = stratum.deleteTenant;
