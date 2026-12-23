// Loaded with `node --require` by the doctor readiness test. It sets the
// Node.js version that the CLI sees, so the test can pass on any Node.js.
Object.defineProperty(process, "versions", {
  value: Object.freeze({ ...process.versions, node: process.env.STRATUM_IT_NODE_VERSION || "22.12.0" }),
  configurable: true,
});
