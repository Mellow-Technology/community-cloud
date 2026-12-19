/**
 * @file
 * What a checkout carries is k8s/ as it is.
 *
 * A run from a checkout builds the database in memory from k8s/ and
 * the plugin builds (src/util/embeddedDatabase.ts), rather than
 * reading src/generated/embedded.sqlite, which isn't committed and is
 * only written for compiling. So an edit to a manifest is what the
 * next run applies, with nothing to rebuild. A release once went on
 * applying an old image because a committed copy hadn't been rebuilt;
 * this is what stops that coming back.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

import { hasEmbeddedFile, listEmbeddedFiles, readEmbeddedFile } from "../util/embedded.ts";
import { isCarried } from "../util/embeddedDatabase.ts";
import { REPO_ROOT } from "./helpers.ts";

// What build:embedded stores besides k8s/
const PLUGIN_PREFIX = "headlamp-plugins/";

// A whole embed:// path written out in the code. One that ends in a
// slash, or has a ${...} after it, is a prefix something is added to,
// and isn't a file to look up.
const EMBED_PATH = /embed:\/\/([A-Za-z0-9_.\/-]+)(?![A-Za-z0-9_.\/$-])/g;

/**
 * Every manifest under k8s/, by the path it's stored under.
 *
 * @param directory
 * @returns
 */
function manifestsOnDisk(directory = join(REPO_ROOT, "k8s")): Map<string, string> {
  const found = new Map<string, string>();
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      for (const [key, value] of manifestsOnDisk(path)) {
        found.set(key, value);
      }
    } else if (isCarried(relative(join(REPO_ROOT, "k8s"), path).split("\\").join("/"))) {
      found.set(relative(join(REPO_ROOT, "k8s"), path), readFileSync(path, "utf8"));
    }
  }
  return found;
}

describe("what a checkout carries", () => {
  const carried = new Map(
    listEmbeddedFiles()
      .filter((path) => !path.startsWith(PLUGIN_PREFIX))
      .map((path) => [path, readEmbeddedFile(path)]),
  );
  const onDisk = manifestsOnDisk();

  it("is every manifest in k8s/, as it is there", () => {
    const stale = [...onDisk].filter(([path, contents]) => carried.get(path) !== contents).map(([path]) => path);
    assert.deepEqual(stale, []);
  });

  it("is nothing k8s/ doesn't have", () => {
    assert.deepEqual([...carried.keys()].filter((path) => !onDisk.has(path)), []);
  });
});

/**
 * Every source file of the installer, tests aside.
 *
 * @param directory
 * @returns
 */
function sources(directory = join(REPO_ROOT, "installer", "src")): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== "test" && entry.name !== "generated") {
        found.push(...sources(path));
      }
    } else if (/\.tsx?$/.test(entry.name)) {
      found.push(path);
    }
  }
  return found;
}

describe("what the code asks for", () => {
  // The profile for build nodes has no extension, and for a while
  // wasn't carried at all: the build-node bundle failed on its first
  // step, from a checkout and from a release alike.
  it("is carried, whatever its name", () => {
    const missing: string[] = [];
    for (const file of sources()) {
      // Comments are where the made-up examples are
      const code = readFileSync(file, "utf8")
        .split("\n")
        .filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line))
        .join("\n");
      for (const [, path] of code.matchAll(EMBED_PATH)) {
        if (path !== undefined && !path.endsWith("/") && !hasEmbeddedFile(path)) {
          missing.push(`${relative(REPO_ROOT, file)}: embed://${path}`);
        }
      }
    }
    assert.deepEqual(missing, []);
  });

  it("includes the AppArmor profile for build nodes", () => {
    assert.match(readEmbeddedFile("embed://nodes/apparmor/cc-buildkit"), /profile cc-buildkit/);
  });

  it("leaves out what's only for people", () => {
    assert.equal(isCarried("nodes/README.md"), false);
    assert.equal(isCarried("apps/picoclaw/config.json"), false);
    assert.equal(isCarried("nodes/apparmor/cc-buildkit"), true);
  });
});
