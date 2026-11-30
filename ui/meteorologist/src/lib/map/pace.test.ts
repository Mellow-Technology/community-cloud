import { describe, expect, test } from "bun:test";

import { pace, PACES } from "./pace";

const QUIETEST = PACES[0];
const BUSIEST = PACES[PACES.length - 1]!;

describe("pace", () => {
  test("the busiest link moves fastest", () => {
    expect(pace(500, 500)).toBe(BUSIEST);
  });

  test("a quieter link moves slower", () => {
    expect(pace(5, 500)).toBeGreaterThan(pace(100, 500));
    expect(pace(100, 500)).toBeGreaterThanOrEqual(pace(500, 500));
  });

  test("it's relative: the same rate is slow next to a busy link and fast alone", () => {
    expect(pace(10, 10)).toBe(BUSIEST);
    expect(pace(10, 5000)).toBeGreaterThan(pace(10, 10));
  });

  test("small changes in rate keep a link's step", () => {
    expect(pace(200, 500)).toBe(pace(210, 500));
  });

  test("no traffic, or nothing to compare with, is the slowest step", () => {
    expect(pace(0, 500)).toBe(QUIETEST);
    expect(pace(5, 0)).toBe(QUIETEST);
    expect(pace(Number.NaN, 5)).toBe(QUIETEST);
  });
});
