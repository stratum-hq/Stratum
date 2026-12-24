// 2.0 requires Node.js 22.12 or later (FR-platforms-1 and FR-platforms-2).
// This test fails when a package.json or a Node.js image accepts an older one.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

/** Return the tracked files that match the git pathspecs. */
function tracked(...pathspecs) {
  return execFileSync("git", ["ls-files", "--", ...pathspecs], { cwd: ROOT, encoding: "utf8" })
    .split("\n")
    .filter(Boolean);
}

const read = (file) => readFileSync(join(ROOT, file), "utf8");

// @stratum-hq/stratum holds no code, so it declares no engine range.
const manifests = ["package.json", ...tracked(":(glob)packages/*/package.json")].filter(
  (file) => file !== "packages/stratum/package.json",
);

describe("engine ranges", () => {
  it.each(manifests)("%s requires Node.js 22.12 or later", (file) => {
    const { engines, private: isPrivate } = JSON.parse(read(file));
    // A private workspace without a range is never installed by a user.
    if (isPrivate && file !== "package.json" && !engines) return;
    expect(engines?.node).toBe(">=22.12.0");
  });
});

/**
 * Return the tag of each Node.js image that `text`, a Dockerfile or a Compose
 * file, starts from. The image can have flags of `FROM` and a registry prefix.
 */
function nodeImageTags(text) {
  const image = /(?:\bFROM(?:\s+--\S+)*|\bimage:)\s+["']?(?:[\w.:-]+\/)*node:([\w.-]+)/g;
  return [...text.matchAll(image)].map((match) => match[1]);
}

/** Return each version that a `node-version` key of a workflow names. */
function workflowVersions(text) {
  return [...text.matchAll(/^\s*node-version:(.*)$/gm)]
    .map((match) => match[1].trim())
    // A matrix expression repeats the versions of the `node-version` list.
    .filter((value) => !value.startsWith("${{"))
    .flatMap((value) => value.match(/[\w.]+/g) ?? [value]);
}

/** Report whether a version such as `24-alpine` names Node.js 22.12 or later. */
function isSupported(tag) {
  const [major, minor] = tag.split("-")[0].split(".").map(Number);
  // A bare `22` is the newest release of that line, which is later than 22.12.
  return major > 22 || (major === 22 && (minor === undefined || minor >= 12));
}

describe("nodeImageTags", () => {
  it.each([
    ["FROM node:20-alpine AS builder", ["20-alpine"]],
    ["FROM --platform=$BUILDPLATFORM node:20", ["20"]],
    ["FROM docker.io/library/node:20", ["20"]],
    ["FROM --platform=linux/amd64 registry.example:5000/node:22.11", ["22.11"]],
    ['    image: "node:24-alpine"', ["24-alpine"]],
    ["FROM nginx:alpine AS runner", []],
    ["    image: postgres:16-alpine", []],
  ])("reads %s", (text, tags) => {
    expect(nodeImageTags(text)).toEqual(tags);
  });
});

describe("Node.js images", () => {
  const files = tracked(
    ":(glob)**/Dockerfile*",
    ":(glob)**/*.Dockerfile",
    ":(glob)**/*compose*.yml",
    ":(glob)**/*compose*.yaml",
  );
  // The generators hold the text of the Docker files that they write.
  const generators = tracked("packages/create/src", "packages/cli/src/commands").filter(
    (file) => !file.includes("__tests__"),
  );

  it("finds the images of the repository", () => {
    expect(files.flatMap((file) => nodeImageTags(read(file))).length).toBeGreaterThan(0);
  });

  it.each([...files, ...generators])("%s starts from no Node.js older than 22.12", (file) => {
    expect(nodeImageTags(read(file)).filter((tag) => !isSupported(tag))).toEqual([]);
  });
});

describe("workflows", () => {
  const workflows = tracked(".github/workflows");

  it("name a Node.js version", () => {
    expect(workflows.flatMap((file) => workflowVersions(read(file))).length).toBeGreaterThan(0);
  });

  it.each(workflows)("%s runs no Node.js older than 22.12", (file) => {
    expect(workflowVersions(read(file)).filter((version) => !isSupported(version))).toEqual([]);
  });
});
