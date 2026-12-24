import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { redactUrlForAudit } from "../url-redaction.js";

const fp = (path: string) => createHash("sha256").update(path, "utf8").digest("hex").slice(0, 12);

describe("redactUrlForAudit", () => {
  it.each([
    ["https://hooks.example.test", "https://hooks.example.test/"],
    ["https://hooks.example.test/", "https://hooks.example.test/"],
    ["http://hooks.example.test/?only=query", "http://hooks.example.test/"],
    ["https://Hooks.Example.test/services/T1?x=1#f", `https://Hooks.Example.test/#fp=${fp("/services/T1")}`],
    ["https://u:p@hooks.example.test:8443/a%20b/c", `https://hooks.example.test:8443/#fp=${fp("/a%20b/c")}`],
    ["https://a@b@hooks.example.test/p", `https://hooks.example.test/#fp=${fp("/p")}`],
    ["https://hooks.example.test/caf\u00e9/\u00fc", `https://hooks.example.test/#fp=${fp("/caf\u00e9/\u00fc")}`],
    ["https://hooks.example.test/#fp=0123456789ab", "https://hooks.example.test/#fp=0123456789ab"],
    ["mailto:ops@example.test", "[REDACTED]"],
  ])("records %s as %s", (url, recorded) => {
    expect(redactUrlForAudit(url)).toBe(recorded);
  });
});
