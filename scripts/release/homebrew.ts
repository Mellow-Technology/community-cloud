/**
 * @file
 * Writes the Homebrew formula for a release of the installer, from the
 * template beside this and the release's own SHA256SUMS.
 *
 * Homebrew installs from a tap, a repository of formulae. Ours is
 * Mellow-Technology/homebrew-tap, apart from this one because Homebrew
 * clones the whole of a tap onto everyone's machine, and because a
 * formula names checksums that only exist once the release is built, so
 * kept here it would need a commit to main after every release.
 *
 * The formula installs the executables the release already has, from
 * their .tar.gz archives. Building
 * from source, as Homebrew's own formulae do, would need Bun and the
 * Headlamp plugins' Node toolchain for the same result.
 *
 * .github/workflows/installer.yml runs this after it publishes:
 *
 *   bun scripts/release/homebrew.ts 0.15.0 SHA256SUMS > Formula/community-cloud.rb
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { installer } from "./installer";
import { ROOT, parseVersion, tagFor } from "./release";

export const FORMULA_TEMPLATE = "scripts/release/homebrew/community-cloud.rb";

// What the formula downloads: each executable's archive, which the
// release has beside the executable itself. Under half the size, and
// Homebrew unpacks it before "install" runs.
export const ARCHIVE = ".tar.gz";

const DOWNLOADS = "https://github.com/Mellow-Technology/community-cloud/releases/download";

/**
 * The checksum of each file a SHA256SUMS lists.
 *
 * @param text
 * @returns
 */
export function parseChecksums(text: string): Map<string, string> {
  const sums = new Map<string, string>();
  for (const line of text.split("\n")) {
    const match = /^([0-9a-f]{64}) [ *](\S+)$/.exec(line.trim());
    if (match) {
      sums.set(match[2]!, match[1]!);
    }
  }
  return sums;
}

/**
 * Fill in the formula for one release. Throws when the release is
 * missing an executable the formula offers, rather than publish a
 * formula that fails on somebody's machine.
 *
 * @param template
 * @param version
 * @param checksums
 * @returns
 */
export function renderFormula(template: string, version: string, checksums: Map<string, string>): string {
  if (parseVersion(version) === undefined) {
    throw new Error(`"${version}" isn't a version.`);
  }
  const tag = tagFor(installer, version);
  return template.replaceAll(/\{\{(\w+)(?::([\w-]+))?\}\}/g, (placeholder, what: string, target?: string) => {
    if (what === "version") {
      return version;
    }
    const file = `community-cloud-${target}${ARCHIVE}`;
    const sum = checksums.get(file);
    if (sum === undefined) {
      throw new Error(`SHA256SUMS has no ${file}, which ${FORMULA_TEMPLATE} installs.`);
    }
    if (what === "url") {
      return `${DOWNLOADS}/${tag}/${file}`;
    }
    if (what === "sha256") {
      return sum;
    }
    throw new Error(`${FORMULA_TEMPLATE} has ${placeholder}, which nothing fills in.`);
  });
}

if (import.meta.main) {
  const [version, sums] = process.argv.slice(2);
  if (version === undefined || sums === undefined) {
    console.error("Usage: bun scripts/release/homebrew.ts <version> <SHA256SUMS>");
    process.exit(1);
  }
  const template = await readFile(join(ROOT, FORMULA_TEMPLATE), "utf8");
  process.stdout.write(renderFormula(template, version, parseChecksums(await readFile(sums, "utf8"))));
}
