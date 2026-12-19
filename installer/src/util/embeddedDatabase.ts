/**
 * @file
 * Build the database of manifests the installer carries, from a
 * checkout of the repository.
 *
 * Two things use it. scripts/generateEmbedded.ts writes the result to
 * src/generated/embedded.sqlite for "bun build --compile" to carry into
 * an executable, which has no repository next to it. And a run from a
 * checkout builds it in memory every time instead of reading that
 * file, so what it applies is always k8s/ as it is, never a copy
 * someone forgot to rebuild.
 *
 * The file isn't committed. It used to be, and every change under k8s/
 * in two pull requests at once made them conflict over it.
 *
 * One row per file, looked up by path. Paths lose the leading "k8s/",
 * which only exists to keep the repository tidy and is no use to
 * someone typing one: k8s/ai/Models/Models.yaml is stored as
 * ai/Models/Models.yaml.
 *
 * The Headlamp plugins in headlamp/plugins/ go in too, built: each
 * one's main.js and package.json, under headlamp-plugins/<name>/.
 * They're what the headlamp package mounts into Headlamp, and a
 * cluster has no npm to build them with. A plugin that hasn't been
 * built is left out, and reported, so the caller can say so.
 */
import { Database } from "bun:sqlite";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

// Where the manifests are, from the repository's root
export const SOURCE_DIRECTORY = "k8s";

// The manifests and values files, wherever they are. The READMEs under
// k8s/ are for people reading the repository, and nothing at runtime
// opens them.
export const EMBED_EXTENSIONS = [".yaml", ".yml"];

// Directories under k8s/ carried whole. What's in them is written onto
// a node as it is, under the name the program reading it expects, so
// it has no extension to go by: an AppArmor profile is the first. A
// README there is still only for people.
export const EMBED_DIRECTORIES = ["nodes"];
const NEVER_EMBEDDED = ["README.md"];

/**
 * Whether a file under k8s/ is carried.
 *
 * @param path from k8s/, with forward slashes
 * @returns
 */
export function isCarried(path: string): boolean {
  const name = path.slice(path.lastIndexOf("/") + 1);

  if (EMBED_EXTENSIONS.some((extension) => name.endsWith(extension))) {
    return true;
  }

  return !NEVER_EMBEDDED.includes(name) && EMBED_DIRECTORIES.some((directory) => path.startsWith(`${directory}/`));
}

// Where the Headlamp plugins are, and where they're stored. The two
// files are the whole of a built plugin as far as Headlamp is
// concerned: it skips a folder without both.
const PLUGIN_DIRECTORY = "headlamp/plugins";
export const PLUGIN_PREFIX = "headlamp-plugins";
const PLUGIN_FILES: [string, string][] = [
  ["dist/main.js", "main.js"],
  ["package.json", "package.json"],
];

/**
 * What went into a database.
 *
 * - database: in memory; serialize() it to write a file
 * - manifests / plugins: how many of each
 * - unbuilt: plugins left out because they haven't been built
 * - bytes: the size of everything stored
 */
export interface BuiltDatabase {
  database: Database;
  manifests: number;
  plugins: number;
  unbuilt: string[];
  bytes: number;
}

/**
 * Every file worth embedding, relative to the repository's root.
 *
 * Sorted, so the same tree always produces the same rows in the same
 * order.
 *
 * @param root
 * @param directory
 * @returns
 */
function findFiles(root: string, directory: string): string[] {
  const entries = readdirSync(join(root, directory), { withFileTypes: true });
  const found: string[] = [];

  for (const entry of entries.sort((one, other) => one.name.localeCompare(other.name))) {
    const path = join(directory, entry.name);

    if (entry.isDirectory()) {
      found.push(...findFiles(root, path));
    } else if (isCarried(relative(SOURCE_DIRECTORY, path).split("\\").join("/"))) {
      found.push(path);
    }
  }

  return found;
}

/**
 * The built Headlamp plugins, as [where it is, where it's stored], and
 * the ones not built.
 *
 * @param root
 * @returns
 */
function findPlugins(root: string): { files: [string, string][]; unbuilt: string[] } {
  const directory = join(root, PLUGIN_DIRECTORY);
  const files: [string, string][] = [];
  const unbuilt: string[] = [];

  if (!existsSync(directory)) {
    return { files, unbuilt };
  }

  const entries = readdirSync(directory, { withFileTypes: true });
  for (const entry of entries.sort((one, other) => one.name.localeCompare(other.name))) {
    if (!entry.isDirectory()) {
      continue;
    }

    const plugin = join(PLUGIN_DIRECTORY, entry.name);
    const pluginFiles = PLUGIN_FILES.map(([from, to]): [string, string] => [
      join(plugin, from),
      `${PLUGIN_PREFIX}/${entry.name}/${to}`,
    ]);

    // A folder without a package.json isn't a plugin, and one with no
    // build is a plugin nobody has built here yet
    const [main, packageJson] = pluginFiles.map(([from]) => existsSync(join(root, from)));
    if (!packageJson) {
      continue;
    }
    if (!main) {
      unbuilt.push(entry.name);
      continue;
    }

    files.push(...pluginFiles);
  }

  return { files, unbuilt };
}

/**
 * Build the database from a checkout.
 *
 * @param root the repository's root
 * @returns
 */
export function buildEmbeddedDatabase(root: string): BuiltDatabase {
  const database = new Database(":memory:");
  database.run("CREATE TABLE files (path TEXT NOT NULL, contents TEXT NOT NULL)");
  database.run("CREATE UNIQUE INDEX files_path ON files (path)");

  const insert = database.prepare("INSERT INTO files (path, contents) VALUES ($path, $contents)");
  let bytes = 0;

  const manifests = findFiles(root, SOURCE_DIRECTORY);
  for (const file of manifests) {
    const contents = readFileSync(join(root, file), "utf8");
    bytes += contents.length;

    // Stored without the "k8s/" prefix, and with forward slashes, so
    // the path is the same one on every platform
    const path = relative(SOURCE_DIRECTORY, file).split("\\").join("/");
    insert.run({ $path: path, $contents: contents });
  }

  const plugins = findPlugins(root);
  for (const [from, path] of plugins.files) {
    const contents = readFileSync(join(root, from), "utf8");
    bytes += contents.length;
    insert.run({ $path: path, $contents: contents });
  }

  return {
    database,
    manifests: manifests.length,
    plugins: plugins.files.length / PLUGIN_FILES.length,
    unbuilt: plugins.unbuilt,
    bytes,
  };
}
