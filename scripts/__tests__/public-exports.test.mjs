// FR-release-4: a change of the public exports of a package fails here. The
// list makes each new or removed name a visible line in the pull request.

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { LIST, UPDATE_COMMAND, readPublicExports } from "../public-exports.mjs";

describe("public exports", () => {
  it(
    "match scripts/public-exports.json",
    () => {
      expect(
        readPublicExports(),
        `The public exports differ from scripts/public-exports.json. If the change is intended, run \`${UPDATE_COMMAND}\` and commit the file.`,
      ).toEqual(JSON.parse(readFileSync(LIST, "utf8")));
    },
    // The compiler reads the declaration files of every package.
    60_000,
  );
});
