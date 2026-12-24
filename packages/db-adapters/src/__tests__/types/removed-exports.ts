// An import of an export that 2.0 removed must fail the type check.

// @ts-expect-error 2.0 removed withRlsBypass.
import { withRlsBypass } from "@stratum-hq/db-adapters";

export { withRlsBypass };
