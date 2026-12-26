/**
 * @file
 * Small facts about an application, worded for the pages.
 */
import type { WebApplication } from "./types";
import { DEFAULT_TAG } from "./types";

/**
 * What the application asks Cirrus for, as short names.
 *
 * @param app
 * @returns
 */
export function requestedServices(app: WebApplication): string[] {
  const spec = app.spec;
  return [
    spec.postgres !== undefined && "Postgres",
    spec.bucket !== undefined && "Bucket",
    (spec.volumes?.length ?? 0) > 0 && "Volumes",
    spec.rabbitmq !== undefined && "RabbitMQ",
    spec.source?.gitlab !== undefined && "GitLab",
    spec.source?.forgejo !== undefined && "Forgejo",
    spec.source?.github !== undefined && "GitHub",
    spec.migrations !== undefined && "Migrations",
  ].filter((name): name is string => name !== false);
}

/**
 * The image the spec names, with its tag.
 *
 * @param app
 * @returns
 */
export function specImage(app: WebApplication): string {
  return `${app.spec.image.repository}:${app.spec.image.tag ?? DEFAULT_TAG}`;
}

/**
 * The image actually running, or else the one the spec names.
 *
 * @param app
 * @returns
 */
export function shownImage(app: WebApplication): string {
  return app.status?.deployedImage ?? specImage(app);
}

/**
 * The page for one application.
 *
 * @param app
 * @returns
 */
export function appHref(app: WebApplication): string {
  return `/apps/${encodeURIComponent(app.metadata.namespace ?? "")}/${encodeURIComponent(app.metadata.name)}`;
}

/**
 * The port it's served on, and where that came from: the spec, or the
 * image when the spec leaves it out.
 *
 * @param app
 * @returns
 */
export function portLabel(app: WebApplication): string {
  if (app.spec.port !== undefined) {
    return String(app.spec.port);
  }
  return app.status?.port !== undefined
    ? `${app.status.port}, from the image`
    : "From the image, once Cirrus has read it";
}

/**
 * Where an application sorts by when it was last deployed: the time
 * itself, so the oldest comes first, and one with no time last.
 *
 * @param deployedAt
 * @returns
 */
export function deployedOrder(deployedAt: string | undefined): number {
  const at = deployedAt ? Date.parse(deployedAt) : Number.NaN;
  return Number.isNaN(at) ? Number.MAX_SAFE_INTEGER : at;
}
