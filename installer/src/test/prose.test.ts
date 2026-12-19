/**
 * @file
 * Messages laid out a point to a line.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { cutMiddle, layOut, splitIntoPoints } from "../util/prose.ts";
import { ConsoleReporter } from "../pipeline/reporter.ts";

describe("splitting a message into points", () => {
  it("breaks after sentences and clauses", () => {
    assert.deepEqual(
      splitIntoPoints("Labels don't match: a is missing; b is missing. Run it again! Why? Nobody knows"),
      ["Labels don't match: a is missing;", "b is missing.", "Run it again!", "Why?", "Nobody knows"],
    );
  });

  it("leaves versions, file names and abbreviations alone", () => {
    assert.deepEqual(
      splitIntoPoints("Found k3s 1.31.2 in /etc/rancher/k3s.yaml, e.g. on cc.example.com. Fine."),
      ["Found k3s 1.31.2 in /etc/rancher/k3s.yaml, e.g. on cc.example.com.", "Fine."],
    );
  });

  it("never breaks inside quotes", () => {
    assert.deepEqual(
      splitIntoPoints('Add "kyle ALL=(ALL) NOPASSWD: ALL. Really; yes" to sudoers. Then retry.'),
      ['Add "kyle ALL=(ALL) NOPASSWD: ALL. Really; yes" to sudoers.', "Then retry."],
    );
  });

  it("keeps the message's own line breaks", () => {
    assert.deepEqual(splitIntoPoints("one\n\ntwo. three"), ["one", "two.", "three"]);
  });
});

describe("laying a message out", () => {
  it("indents every line, wrapped ones included, and keeps inside the width", () => {
    const lines = layOut(
      "Short one. This sentence is rather longer than the room it is given and has to wrap onto more lines.",
      "    ",
      44,
    );

    assert.equal(lines[0], "    Short one.");
    assert.ok(lines.length > 2);

    for (const line of lines) {
      assert.ok(line.startsWith("    ") && !line.startsWith("     "), `"${line}" should be indented exactly`);
      assert.ok(line.length <= 44, `"${line}" is wider than 44`);
    }
  });

  it("breaks a long point after its colon before anywhere else", () => {
    assert.deepEqual(layOut("Available: reno cubic", "", 40), ["Available: reno cubic"]);
    assert.deepEqual(
      layOut('The labels don\'t match what was configured: role/worker-gpu is missing', "", 50),
      ["The labels don't match what was configured:", "role/worker-gpu is missing"],
    );
    assert.deepEqual(
      layOut('Put "a: b" somewhere sensible, and then go on at some length: done', "", 40),
      ['Put "a: b" somewhere sensible, and then', "go on at some length:", "done"],
    );
  });

  it("puts a word wider than the room on a line of its own rather than splitting it", () => {
    const long = "x".repeat(50);

    assert.deepEqual(layOut(`see ${long} here`, "", 30), ["see", long, "here"]);
  });
});

describe("cutting a long failure down", () => {
  const lines = Array.from({ length: 20 }, (_, index) => `line ${index + 1}`);
  const marker = (left: number) => `(${left} more)`;

  it("keeps the start and the end, and says how much went", () => {
    assert.deepEqual(cutMiddle(lines, 2, 3, marker), ["line 1", "line 2", "(15 more)", "line 18", "line 19", "line 20"]);
  });

  it("leaves alone what a marker wouldn't shorten", () => {
    assert.deepEqual(cutMiddle(lines.slice(0, 6), 2, 3, marker), lines.slice(0, 6));
    assert.equal(cutMiddle(lines.slice(0, 7), 2, 3, marker).length, 6);
  });
});

describe("the summary of a failed run", () => {
  // A tool that refuses at length, and then the check's own advice,
  // which is how nearly every check is written. The advice once fell
  // off the end of the summary.
  const refusal = Array.from({ length: 30 }, (_, index) => `Error from server: resource ${index} is forbidden.`).join("\n");
  const advice = "To allow it: kubectl delete thing the-guard";

  it("still has the advice a check ends with", () => {
    let written = "";
    const stream = { write: (text: string) => ((written += text), true), columns: 100 } as any;
    const reporter = new ConsoleReporter(stream, false);

    reporter.finished({
      completed: 3,
      total: 9,
      failures: [{ step: "install-thing", node: "node-a", why: `${refusal}\n${advice}` }],
    } as any);

    assert.match(written, /resource 0 is forbidden/, "what the tool said first");
    assert.match(written, /To allow it: kubectl delete thing the-guard/);
    assert.match(written, /more lines, in the step's own output above/);
    assert.doesNotMatch(written, /resource 15 is forbidden/);
  });
});
