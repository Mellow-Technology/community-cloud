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

import { listEmbeddedFiles, readEmbeddedFile } from "../util/embedded.ts";
import { REPO_ROOT } from "./helpers.ts";

// What build:embedded stores from k8s/, and what it stores besides
const EMBED_EXTENSIONS = [".yaml", ".yml"];
const PLUGIN_PREFIX = "headlamp-plugins/";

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
    } else if (EMBED_EXTENSIONS.some((extension) => entry.name.endsWith(extension))) {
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
