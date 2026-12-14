import { describe, expect, test } from "bun:test";

import { emptyForm, fromForm, toForm } from "../webapp/form";
import type { WebApplication } from "../webapp/types";
import { applyChanges } from "./changes";

const live: WebApplication = {
  apiVersion: "community-cloud.technology/v1alpha1",
  kind: "WebApplication",
  metadata: { name: "shop", namespace: "team-shop", resourceVersion: "7" },
  spec: {
    image: { repository: "registry.gitlab.com/acme/shop", tag: "main" },
    hostnames: ["shop.example.org"],
    postgres: {},
    bucket: { quota: "5Gi" },
    volumes: [{ name: "data", mountPath: "/data", size: "1Gi" }],
    env: [
      { name: "NODE_ENV", value: "production" },
      { name: "STRIPE_KEY", valueFrom: { secretKeyRef: { name: "shop-stripe", key: "key" } } },
    ],
  },
};

/**
 * The resource an update would write.
 *
 * @param changes
 * @returns
 */
function updated(changes: Parameters<typeof applyChanges>[1]) {
  const { form, problems } = applyChanges(toForm(live), changes);
  return { app: fromForm(form, live), problems };
}

describe("an update", () => {
  test("changes what it names and keeps everything else", () => {
    const { app, problems } = updated({ image: { repository: "registry.gitlab.com/acme/shop", tag: "v2" } });
    expect(problems).toEqual([]);
    expect(app.spec.image.tag).toBe("v2");
    expect(app.spec.hostnames).toEqual(["shop.example.org"]);
    expect(app.spec.env).toEqual(live.spec.env);
    expect(app.spec.bucket).toEqual({ quota: "5Gi" });
    expect(app.metadata.resourceVersion).toBe("7");
  });

  test("sets and removes plain variables", () => {
    const { app } = updated({ env: { NODE_ENV: null, LOG_LEVEL: "info" } });
    expect(app.spec.env).toEqual([
      { name: "LOG_LEVEL", value: "info" },
      { name: "STRIPE_KEY", valueFrom: { secretKeyRef: { name: "shop-stripe", key: "key" } } },
    ]);
  });

  test("won't touch a variable read from a Secret", () => {
    expect(updated({ env: { STRIPE_KEY: "sk_live_oops" } }).problems).toEqual([
      "STRIPE_KEY is read from a Secret or ConfigMap, so it can't be changed from here.",
    ]);
  });

  test("won't turn a service off", () => {
    expect(updated({ postgres: false, bucket: false }).problems).toHaveLength(2);
  });

  test("adds a volume, and won't change one that's there", () => {
    const { app } = updated({ volumes: [{ name: "cache", mountPath: "/cache", size: "2Gi", type: "ram" }] });
    expect(app.spec.volumes).toHaveLength(2);
    expect(updated({ volumes: [{ name: "data", mountPath: "/data", size: "50Gi" }] }).problems).toEqual([
      "The volume data is already there. A person changes it in Meteorologist.",
    ]);
    // The same as it is isn't a change
    expect(updated({ volumes: [{ name: "data", mountPath: "/data", size: "1Gi" }] }).problems).toEqual([]);
  });

  test("sets a region, and takes it away with null", () => {
    const { app, problems } = updated({ region: "eur" });
    expect(problems).toEqual([]);
    expect(app.spec.region).toBe("eur");
    const back = applyChanges(toForm(app), { region: null }).form;
    expect(fromForm(back, app).spec.region).toBeUndefined();
    expect(updated({ region: "South East" }).problems).toEqual(["region: A region code, such as sea."]);
  });

  test("says what isn't valid in the agent's own names for the fields", () => {
    expect(updated({ healthCheckPath: "up", resources: { memoryLimit: "lots" } }).problems).toEqual([
      "healthCheckPath: A path, starting with /.",
      "resources.memoryLimit: A Kubernetes quantity, such as 250m, 512Mi or 10Gi.",
    ]);
  });
});

describe("a new application", () => {
  test("gets what was found in its project", () => {
    const { form, problems } = applyChanges(
      { ...emptyForm("sandbox"), name: "blog", imageSource: "other" },
      {
        image: { repository: "ghcr.io/acme/blog", tag: "1.0" },
        postgres: true,
        migrations: { command: ["bin/rails", "db:migrate"] },
        healthCheckPath: "/up",
        gitlab: { project: "acme/blog", connection: "acme-gitlab" },
      },
    );
    expect(problems).toEqual([]);
    const app = fromForm(form);
    expect(app.spec).toMatchObject({
      image: { repository: "ghcr.io/acme/blog", tag: "1.0" },
      postgres: {},
      migrations: { command: ["bin/rails", "db:migrate"] },
      healthCheck: { path: "/up" },
      source: { gitlab: { project: "acme/blog", tokenSecret: { name: "acme-gitlab" }, ref: "main" } },
    });
    expect(app.spec.hostnames).toBeUndefined();
  });
});

describe("Forgejo", () => {
  const fresh = () => ({ ...emptyForm("team"), name: "shop", imageSource: "other" as const });

  test("the cluster's own is named by the repository alone", () => {
    const { form, problems } = applyChanges(fresh(), {
      image: { repository: "git.example.org/team/shop", tag: "latest" },
      forgejo: { repository: "team/shop" },
    });
    expect(problems).toEqual([]);
    expect(fromForm(form).spec.source).toEqual({ forgejo: { repository: "team/shop", ref: "main" } });
  });

  test("another needs its connection and address", () => {
    const missing = applyChanges(fresh(), {
      image: { repository: "codeberg.org/acme/shop", tag: "latest" },
      forgejo: { repository: "acme/shop", connection: "codeberg" },
    });
    expect(missing.problems.some((problem) => problem.startsWith("forgejo.url"))).toBe(true);

    const { form, problems } = applyChanges(fresh(), {
      image: { repository: "codeberg.org/acme/shop", tag: "latest" },
      forgejo: { repository: "acme/shop", connection: "codeberg", url: "https://codeberg.org", ref: "trunk" },
    });
    expect(problems).toEqual([]);
    expect(fromForm(form).spec.source?.forgejo).toEqual({
      repository: "acme/shop",
      ref: "trunk",
      url: "https://codeberg.org",
      tokenSecret: { name: "codeberg", key: "token" },
    });
  });

  test("moving from GitLab drops it", () => {
    const { app, problems } = updated({ forgejo: { repository: "acme/shop" } });
    expect(problems).toEqual([]);
    expect(app.spec.source?.gitlab).toBeUndefined();
    expect(app.spec.source?.forgejo?.repository).toBe("acme/shop");
  });
});

describe("GitHub", () => {
  const fresh = () => ({ ...emptyForm("team"), name: "shop", imageSource: "other" as const });

  test("is a repository through the namespace's connection, on github.com unless told", () => {
    const { form, problems } = applyChanges(fresh(), {
      image: { repository: "ghcr.io/acme/shop", tag: "latest" },
      github: { repository: "acme/shop", connection: "github" },
    });
    expect(problems).toEqual([]);
    expect(fromForm(form).spec.source).toEqual({
      github: { repository: "acme/shop", ref: "main", tokenSecret: { name: "github", key: "token" } },
    });
  });

  test("takes a GitHub Enterprise's address, a branch and tags to follow", () => {
    const { form, problems } = applyChanges(fresh(), {
      image: { repository: "containers.git.example.test/acme/shop", tag: "latest" },
      github: { repository: "acme/shop", connection: "work", url: "https://git.example.test/", tags: "v*" },
    });
    expect(problems).toEqual([]);
    expect(fromForm(form).spec.source?.github).toEqual({
      url: "https://git.example.test",
      repository: "acme/shop",
      ref: "main",
      tags: "v*",
      tokenSecret: { name: "work", key: "token" },
    });
    // An empty pattern goes back to the branch
    const back = applyChanges(form, { github: { repository: "acme/shop", connection: "work", tags: "" } });
    expect(fromForm(back.form).spec.source?.github?.tags).toBeUndefined();
    expect(fromForm(back.form).spec.source?.github?.url).toBe("https://git.example.test");
  });

  test("needs a repository as owner/name, and moving from GitLab drops it", () => {
    const wrong = applyChanges(fresh(), {
      image: { repository: "ghcr.io/acme/shop", tag: "latest" },
      github: { repository: "shop", connection: "github" },
    });
    expect(wrong.problems.some((problem) => problem.startsWith("github.repository"))).toBe(true);

    const { app, problems } = updated({ github: { repository: "acme/shop", connection: "github" } });
    expect(problems).toEqual([]);
    expect(app.spec.source?.gitlab).toBeUndefined();
    expect(app.spec.source?.github?.repository).toBe("acme/shop");
  });
});

describe("Forgejo tags", () => {
  test("following tags, and back to the branch", () => {
    const fresh = { ...emptyForm("team"), name: "shop", imageSource: "other" as const };
    const tagged = applyChanges(fresh, {
      image: { repository: "git.example.org/team/shop", tag: "latest" },
      forgejo: { repository: "team/shop", tags: "v*" },
    });
    expect(tagged.problems).toEqual([]);
    const app = fromForm(tagged.form);
    expect(app.spec.source?.forgejo).toEqual({ repository: "team/shop", ref: "main", tags: "v*" });

    const back = applyChanges(toForm(app), { forgejo: { repository: "team/shop", tags: "" } });
    expect(fromForm(back.form, app).spec.source?.forgejo?.tags).toBeUndefined();

    const kept = applyChanges(toForm(app), { forgejo: { repository: "team/shop", ref: "release" } });
    expect(fromForm(kept.form, app).spec.source?.forgejo?.tags).toBe("v*");
  });
});
