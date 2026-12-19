import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { cirrus } from "./cirrus";
import { ARCHIVE, FORMULA_TEMPLATE, parseChecksums, renderFormula } from "./homebrew";
import { installer } from "./installer";
import { meteorologist } from "./meteorologist";
import {
  ROOT,
  compareVersions,
  latestReleased,
  nextVersion,
  packageJsonPlace,
} from "./release";

describe("versions", () => {
  test("are ordered as semver orders them", () => {
    const ordered = ["0.1.0", "0.2.0-alpha", "0.2.0-rc.1", "0.2.0-rc.2", "0.2.0-rc.10", "0.2.0", "0.10.0", "1.0.0"];
    expect(ordered.toReversed().toSorted(compareVersions)).toEqual(ordered);
  });

  test("count on from the current one", () => {
    expect(nextVersion("0.1.0", "patch")).toBe("0.1.1");
    expect(nextVersion("0.1.3", "minor")).toBe("0.2.0");
    expect(nextVersion("0.4.1", "major")).toBe("1.0.0");
    // A prerelease's patch is the release it was leading up to
    expect(nextVersion("0.2.0-rc.1", "patch")).toBe("0.2.0");
    expect(nextVersion("0.1.0", "0.3.0-rc.1")).toBe("0.3.0-rc.1");
    expect(() => nextVersion("0.1.0", "v0.2")).toThrow();
  });

  test("the newest released is found among every tag", () => {
    const tags = ["cirrus-v0.1.0", "cirrus-v0.10.0", "cirrus-v0.9.0", "installer-v2.0.0", "cirrus-vnope"];
    expect(latestReleased(cirrus, tags)).toBe("0.10.0");
    expect(latestReleased(meteorologist, tags)).toBeUndefined();
  });
});

describe("places", () => {
  test("a package.json's own version is replaced, and nothing else", () => {
    const text = `{\n  "name": "x",\n  "version": "0.1.0",\n  "dependencies": { "y": "0.1.0" }\n}\n`;
    const place = packageJsonPlace("package.json");
    expect(place.read(text)).toBe("0.1.0");
    expect(place.write(text, "0.2.0")).toBe(text.replace(`"version": "0.1.0"`, `"version": "0.2.0"`));
  });

  test("Cargo.lock's cirrus entry is the one changed", () => {
    const lock = `[[package]]\nname = "cfg-if"\nversion = "0.1.0"\n\n[[package]]\nname = "cirrus"\nversion = "0.1.0"\n`;
    const place = cirrus.places[1]!;
    expect(place.write(lock, "0.2.0")).toBe(lock.replace(`"cirrus"\nversion = "0.1.0"`, `"cirrus"\nversion = "0.2.0"`));
  });

  // Each place is found in the repository as it is, so a moved file
  // or a reworded line fails here rather than at release time
  test.each([cirrus, installer, meteorologist])("are all found for $name", async (component) => {
    for (const place of component.places) {
      const text = await readFile(join(ROOT, place.file), "utf8");
      expect(place.read(text)).toMatch(/^\d+\.\d+\.\d+/);
    }
  });
});

describe("the Homebrew formula", () => {
  const targets = ["macos-arm64", "macos-x64", "linux-arm64", "linux-x64"];
  const sums = (names: string[]) =>
    names
      .map(
        (name, index) =>
          // The executable itself is listed too, under another sum
          `${"f".repeat(64)}  community-cloud-${name}\n${String(index).repeat(64)}  community-cloud-${name}.tar.gz\n`,
      )
      .join("");

  test("has every executable's address and its own checksum", async () => {
    const template = await readFile(join(ROOT, FORMULA_TEMPLATE), "utf8");
    const formula = renderFormula(template, "1.2.3", parseChecksums(sums(targets)));
    expect(formula).toContain(`version "1.2.3"`);
    expect(formula).not.toContain("{{");
    for (const [index, target] of targets.entries()) {
      const url = `https://github.com/Mellow-Technology/community-cloud/releases/download/installer-v1.2.3/community-cloud-${target}.tar.gz`;
      expect(formula).toContain(`url "${url}"\n      sha256 "${String(index).repeat(64)}"`);
    }
  });

  test("isn't written for a release that's missing one", async () => {
    const template = await readFile(join(ROOT, FORMULA_TEMPLATE), "utf8");
    expect(() => renderFormula(template, "1.2.3", parseChecksums(sums(targets.slice(1))))).toThrow("macos-arm64");
    expect(() => renderFormula(template, "v1.2", parseChecksums(sums(targets)))).toThrow("isn't a version");
  });

  // The executables are named by the build, so a target renamed there
  // fails here and not at the next release
  test("offers only what the installer is built for", async () => {
    const template = await readFile(join(ROOT, FORMULA_TEMPLATE), "utf8");
    const build = await readFile(join(ROOT, "installer/scripts/build.ts"), "utf8");
    const offered = [...template.matchAll(/\{\{url:([\w-]+)\}\}/g)].map((match) => match[1]);
    expect(offered.toSorted()).toEqual(targets.toSorted());
    for (const target of targets) {
      expect(build).toContain(`output: "community-cloud-${target}"`);
    }
  });

  // The archives are made by the workflow, beside each executable
  test("downloads the archive the workflow makes", async () => {
    const workflow = await readFile(join(ROOT, ".github/workflows/installer.yml"), "utf8");
    expect(ARCHIVE).toBe(".tar.gz");
    expect(workflow).toContain(`gzip -9 > "$NAME${ARCHIVE}"`);
    expect(workflow).toContain("NAME: community-cloud-${{ matrix.target }}");
  });
});
