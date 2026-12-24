import { describe, expect, it, vi } from "vitest";
import type pg from "pg";
import { Stratum, type StratumOptions } from "../stratum.js";
import { noopLogger } from "../logger.js";

const MESSAGE =
  "[stratum] adminPool is required since 2.0: a pool whose login is a member of the control role.\n" +
  "See https://docs.stratum-hq.org/guides/hardening-roles/";

describe("new Stratum() without adminPool", () => {
  // The cast stands for a JavaScript caller, which has no type check.
  it.each([{}, { adminPool: undefined }, { adminPool: null }])("throws with %o", (extra) => {
    const options = { pool: {} as pg.Pool, logger: noopLogger, ...extra } as unknown as StratumOptions;
    expect(() => new Stratum(options)).toThrow(new Error(MESSAGE));
  });

  it("emits no deprecation warning", () => {
    const emitWarning = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
    expect(() => new Stratum({ pool: {} as pg.Pool } as StratumOptions)).toThrow();
    expect(emitWarning).not.toHaveBeenCalled();
    emitWarning.mockRestore();
  });
});
