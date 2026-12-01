/**
 * @file
 * The manifests and values files that ship inside the installer.
 *
 * These live in a SQLite database compiled into the executable, so a
 * released binary can apply the manifests it was built with on a
 * machine that has never seen this repository.
 *
 * They're referred to with an "embed://" URL, which is what tells the
 * installer to look inside itself rather than on disk:
 *
 *   embed://certs/ClusterIssuer.yaml     the copy in the binary
 *   ./ops/my-template.yaml               a file on this machine
 *
 * The paths have no "k8s/" prefix. That directory exists to keep the
 * repository tidy and is no use to anyone typing a path.
 */
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import databaseFile from "../generated/embedded.sqlite" with { type: "file" };
import { buildEmbeddedDatabase } from "./embeddedDatabase.ts";

/**
 * This file's directory, in a checkout.
 *
 * Worked out when asked for rather than as the module loads. In an
 * executable, import.meta.url is still the path it was compiled at,
 * on the Linux machine that built it, and on Windows that's no path at
 * all: with no drive letter, fileURLToPath throws, and the executable
 * would stop before doing anything. There it's simply not a checkout.
 *
 * @returns the directory, or nothing where this isn't a path here
 */
function here(): string | undefined {
  try {
    return fileURLToPath(new URL(".", import.meta.url));
  } catch {
    return undefined;
  }
}

/**
 * The database, opened the first time something asks for it.
 *
 * In an executable it's the file "bun build --compile" carried in,
 * imported with a "file" attribute rather than a "sqlite" one, which
 * compiling doesn't carry. Its bytes are handed to SQLite in memory.
 *
 * In a checkout it's built from k8s/ and the plugin builds, in memory,
 * every run (src/util/embeddedDatabase.ts), so an edit to a manifest
 * applies without rebuilding anything. The file beside it is ignored
 * there: it's only for compiling, and may well be out of date.
 *
 * Either way it's not worth doing on a command that never asks.
 */
let database: Database | undefined = undefined;

/**
 * Whether this is a checkout rather than an executable. In an
 * executable the import is a path into Bun's own filesystem, with a
 * hashed name, not the file beside this one.
 *
 * @returns
 */
function isCheckout(): boolean {
  const directory = here();
  return directory !== undefined && resolve(databaseFile) === resolve(directory, "..", "generated", "embedded.sqlite");
}

/**
 * @returns the embedded database
 */
function getDatabase(): Database {
  if (database === undefined) {
    if (isCheckout()) {
      // From src/util, the root of the repository
      const built = buildEmbeddedDatabase(join(here()!, "..", "..", ".."));
      for (const name of built.unbuilt) {
        console.warn(`The Headlamp plugin ${name} hasn't been built, so it's left out. Run "bun run build:plugins" in installer/.`);
      }
      database = built.database;
    } else {
      database = Database.deserialize(readFileSync(databaseFile));
    }
  }

  return database;
}

/**
 * What marks a path as one of ours.
 */
export const EMBED_SCHEME = "embed://";

/**
 * Whether a path refers to a file inside the installer.
 *
 * @param path
 * @returns
 */
export function isEmbeddedPath(path: string): boolean {
  return path.startsWith(EMBED_SCHEME);
}

/**
 * Turn an embed:// URL into the path stored in the database.
 *
 * Tolerates a leading slash or a "k8s/" prefix, since both are easy
 * things to type and neither is wrong in spirit.
 *
 * @param path
 * @returns
 */
export function toEmbeddedPath(path: string): string {
  const withoutScheme = isEmbeddedPath(path) ? path.slice(EMBED_SCHEME.length) : path;

  return withoutScheme.replace(/^\/+/, "").replace(/^k8s\//, "");
}

/**
 * Read a file that ships with the installer.
 *
 * @param path an embed:// URL, or the path within it
 * @returns
 */
export function readEmbeddedFile(path: string): string {
  const wanted = toEmbeddedPath(path);

  const row = getDatabase()
    .query("SELECT contents FROM files WHERE path = ?")
    .get(wanted) as { contents: string } | null;

  if (row === null || row === undefined) {
    throw new Error(
      `"${path}" isn't one of the files that ships with the installer.${suggest(wanted)}`,
    );
  }

  return row.contents;
}

/**
 * Whether a file ships with the installer.
 *
 * @param path
 * @returns
 */
export function hasEmbeddedFile(path: string): boolean {
  const row = getDatabase()
    .query("SELECT 1 FROM files WHERE path = ?")
    .get(toEmbeddedPath(path)) as unknown;

  return row !== null && row !== undefined;
}

/**
 * Every file that ships with the installer.
 *
 * @returns
 */
export function listEmbeddedFiles(): string[] {
  const rows = getDatabase().query("SELECT path FROM files ORDER BY path").all() as {
    path: string;
  }[];

  return rows.map((row) => row.path);
}

/**
 * Point at something close to what was asked for.
 *
 * Typing one of these by hand is easy to get slightly wrong, and a
 * list of everything would be 44 lines, so this offers the ones
 * sharing a directory or a name.
 *
 * @param wanted
 * @returns
 */
function suggest(wanted: string): string {
  const name = wanted.split("/").pop();
  const directory = wanted.includes("/") ? wanted.slice(0, wanted.lastIndexOf("/")) : "";

  const near = listEmbeddedFiles().filter(
    (path) =>
      (directory !== "" && path.startsWith(`${directory}/`)) ||
      (name !== undefined && name !== "" && path.toLowerCase().includes(name.toLowerCase())),
  );

  if (near.length === 0) {
    return " Run \"list-embedded\" to see what does.";
  }

  return ` Did you mean one of these?\n  ${near.map((path) => `${EMBED_SCHEME}${path}`).join("\n  ")}`;
}
