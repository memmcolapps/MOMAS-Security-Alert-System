import { describe, expect, test } from "bun:test";
import { audienceFor, canEditPlace, canSeePlace, circleOf, liveDurationMinutes, placeInput, ringArea, type Circle } from "./rules";

const member = (organization_id: number, role = "operator", unit_id: number | null = null) => ({
  id: 10,
  platform_role: "none",
  active_membership: { organization_id, role, unit_id, scope_level: unit_id ? "unit" : "organization" },
});

const orgA: Circle = { organizationId: 1, unitId: 5, platform: false, manager: false };
const orgAManager: Circle = { organizationId: 1, unitId: null, platform: false, manager: true };
const orgB: Circle = { organizationId: 2, unitId: null, platform: false, manager: false };
const platform: Circle = { organizationId: null, unitId: null, platform: true, manager: true };

const place = (patch = {}) => ({ created_by: 99, organization_id: 1, unit_id: 5, visibility: "org", ...patch });

describe("circleOf", () => {
  test("an org member's circle is their organization and unit", () => {
    expect(circleOf(member(1, "operator", 5))).toEqual({ organizationId: 1, unitId: 5, platform: false, manager: false });
  });
  test("platform staff share among platform staff, with no team", () => {
    expect(circleOf({ id: 1, platform_role: "ops", memberships: [] })).toEqual({ organizationId: null, unitId: null, platform: true, manager: true });
  });
  test("someone with no organization has no circle", () => {
    expect(circleOf({ id: 1, platform_role: "none", memberships: [] })).toBeNull();
  });
});

describe("who sees a place", () => {
  test("another organization never sees it, whatever its visibility", () => {
    expect(canSeePlace(orgB, 10, place())).toBe(false);
    expect(canSeePlace(orgB, 10, place({ visibility: "team" }))).toBe(false);
  });
  test("a private place is only its maker's, even for a manager or platform staff", () => {
    expect(canSeePlace(orgA, 10, place({ visibility: "private" }))).toBe(false);
    expect(canSeePlace(orgAManager, 10, place({ visibility: "private" }))).toBe(false);
    expect(canSeePlace(platform, 10, place({ visibility: "private" }))).toBe(false);
    expect(canSeePlace(orgA, 99, place({ visibility: "private" }))).toBe(true);
  });
  test("a team place is seen by that team and by managers, not the rest of the org", () => {
    expect(canSeePlace(orgA, 10, place({ visibility: "team" }))).toBe(true);
    expect(canSeePlace({ ...orgA, unitId: 6 }, 10, place({ visibility: "team" }))).toBe(false);
    expect(canSeePlace({ ...orgA, unitId: null }, 10, place({ visibility: "team" }))).toBe(false);
    expect(canSeePlace(orgAManager, 10, place({ visibility: "team" }))).toBe(true);
  });
  test("a maker who moved to another organization no longer sees what they left behind", () => {
    expect(canSeePlace(orgB, 99, place({ visibility: "private" }))).toBe(false);
  });
  test("only the maker or a manager can change a shared place", () => {
    expect(canEditPlace(orgA, 10, place())).toBe(false);
    expect(canEditPlace(orgA, 99, place())).toBe(true);
    expect(canEditPlace(orgAManager, 10, place())).toBe(true);
    expect(canEditPlace(orgAManager, 10, place({ visibility: "private" }))).toBe(false);
  });
});

describe("checking input", () => {
  test("team sharing needs a team", () => {
    expect(() => audienceFor({ ...orgA, unitId: null }, { audience: "team" })).toThrow();
    expect(audienceFor(orgA, { audience: "team" }).audience).toBe("team");
  });
  test("picking people needs at least one valid person", () => {
    expect(() => audienceFor(orgA, { audience: "people", recipient_ids: ["x", -1] })).toThrow();
    expect(audienceFor(orgA, { audience: "people", recipient_ids: [3, "3", 4] }).people).toEqual([3, 4]);
  });
  test("live sharing always ends: 15 min, 1 hour, or 12 hours at most", () => {
    expect(liveDurationMinutes(15)).toBe(15);
    expect(liveDurationMinutes("until_stopped")).toBe(720);
    expect(() => liveDurationMinutes(100000)).toThrow();
  });
  test("an area gets its size and centre worked out on the server", () => {
    // About 100 m x 100 m near Abuja.
    const square = [[7.49, 9.06], [7.49091, 9.06], [7.49091, 9.0609], [7.49, 9.0609]];
    const area = ringArea(square);
    expect(area).toBeGreaterThan(9500);
    expect(area).toBeLessThan(10500);
    const saved = placeInput(orgA, { name: " Plot 4 ", kind: "area", geometry: square, visibility: "team" });
    expect(saved.name).toBe("Plot 4");
    expect(saved.lat).toBeCloseTo(9.06045, 4);
  });
  test("bad coordinates are refused", () => {
    expect(() => placeInput(orgA, { name: "x", lat: 200, lon: 7 })).toThrow();
    expect(() => placeInput(orgA, { name: "x", lat: "", lon: 7 })).toThrow();
  });
});
