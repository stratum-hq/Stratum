// new Stratum() without adminPool must fail the type check.

import { Stratum } from "@stratum-hq/lib";
import type pg from "pg";

declare const pool: pg.Pool;

// @ts-expect-error adminPool is required since 2.0.
new Stratum({ pool });

new Stratum({ pool, adminPool: pool });
