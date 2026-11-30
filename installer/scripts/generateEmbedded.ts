/**
 * @file
 * Write the database of manifests that travels inside the binary.
 *
 * A compiled executable has no repository next to it, so the values
 * files and manifests in k8s/, and the built Headlamp plugins, have to
 * be carried along. "bun build --compile" embeds a file imported with
 * a "file" attribute, so that's what this writes, to
 * src/generated/embedded.sqlite: what's in it, and why, is in
 * src/util/embeddedDatabase.ts.
 *
 * The file isn't committed, and a run from a checkout doesn't read
 * it; it builds the same thing in memory. It only has to exist, for
 * the import to resolve, and to be current when compiling. So
 * "bun run build" runs this before compiling, and "bun install" runs
 * it once so a fresh checkout has it.
 *
 * A plugin that hasn't been built is left out with a warning; build
 * them first with
 *
 *   bun run build:plugins
 *
 *   bun run build:embedded           write it
 *   bun run build:embedded --quiet   without saying so
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { SOURCE_DIRECTORY, buildEmbeddedDatabase } from "../src/util/embeddedDatabase.ts";

// What gets written, from installer/
const DATABASE_FILE = "src/generated/embedded.sqlite";

// installer/scripts -> the root of the repository
const root = join(fileURLToPath(new URL(".", import.meta.url)), "..", "..");
const quiet = process.argv.includes("--quiet");

const built = buildEmbeddedDatabase(root);
for (const name of built.unbuilt) {
  console.warn(`Left out the Headlamp plugin ${name}, which hasn't been built. Run "bun run build:plugins" first.`);
}

const path = join(root, "installer", DATABASE_FILE);
mkdirSync(dirname(path), { recursive: true });
writeFileSync(path, built.database.serialize());
built.database.close();

if (!quiet) {
  console.log(
    `Embedded ${built.manifests} files from ${SOURCE_DIRECTORY}/ and ${built.plugins} Headlamp plugins (${(built.bytes / 1024).toFixed(0)} KB) into ${DATABASE_FILE}`,
  );
}
