// Each export that 2.0 removed must fail the type check. A name that comes back
// makes its @ts-expect-error unused, and that also fails the check.
// `npm run typecheck` compiles this file through tsconfig.types.json. It never runs.

// @ts-expect-error 2.0 removed createTenantView.
import { createTenantView } from "@stratum-hq/mysql";
// @ts-expect-error 2.0 removed dropTenantView.
import { dropTenantView } from "@stratum-hq/mysql";
// @ts-expect-error 2.0 removed setTenantSession.
import { setTenantSession } from "@stratum-hq/mysql";

export { createTenantView, dropTenantView, setTenantSession };
