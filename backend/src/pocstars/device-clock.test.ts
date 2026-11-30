import { describe, expect, test } from "bun:test";
import { correctDeviceTime } from "./device-clock";

const H = 60 * 60_000;
const S = 1000;
const saved = Date.UTC(2026, 10, 30, 12, 23, 54);

describe("correctDeviceTime", () => {
  test("leaves a correct clock alone, including normal upload lag", () => {
    expect(correctDeviceTime(saved - 20 * S, saved)).toBe(saved - 20 * S);
    expect(correctDeviceTime(saved - 3 * H, saved)).toBe(saved - 3 * H); // backlog after being offline
  });

  test("ignores a few seconds of clock difference between servers", () => {
    expect(correctDeviceTime(saved + 2 * S, saved)).toBe(saved + 2 * S);
  });

  test("takes off a China-time offset (the TK100 case)", () => {
    const taken = saved - 4 * S;
    expect(correctDeviceTime(taken + 8 * H, saved)).toBe(taken);
  });

  test("keeps the real gaps between points in a batch", () => {
    const points = [24, 20, 17, 14].map((lag) => saved - lag * S);
    const fixed = points.map((t) => correctDeviceTime(t + 8 * H, saved));
    expect(fixed).toEqual(points);
  });

  test("handles a late upload and a half-hour zone", () => {
    const taken = saved - 10 * 60_000;
    expect(correctDeviceTime(taken + 8 * H, saved)).toBe(taken);
    expect(correctDeviceTime(saved - 30 * S + 5.5 * H, saved)).toBe(saved - 30 * S);
  });

  test("is safe on a stamp slightly ahead of the offset", () => {
    expect(correctDeviceTime(saved + 8 * H + 500, saved)).toBe(saved + 500);
  });
});
