import assert from "node:assert/strict";
import test from "node:test";
import { formatDecimal, formatDms, parseAt, spotLink } from "./coords.js";

test("coordinates copy in both formats", () => {
  assert.equal(formatDecimal(9.0765, 7.3986), "9.07650, 7.39860");
  assert.equal(formatDms(9.0765, 7.3986), `9°04'35.4"N 7°23'55.0"E`);
  assert.equal(formatDms(-33.8688, -151.2093), `33°52'07.7"S 151°12'33.5"W`);
});

test("seconds that round up to 60 carry into the minute", () => {
  assert.equal(formatDms(9.99999, 7.5), `10°00'00.0"N 7°30'00.0"E`);
});

test("links round-trip", () => {
  const link = spotLink({ lat: 9.0765, lon: 7.3986, placeId: 12 }, "https://ops.example");
  assert.equal(link, "https://ops.example/?at=9.076500,7.398600,17&place=12");
  const at = new URL(link).searchParams.get("at");
  assert.deepEqual(parseAt(at), { lat: 9.0765, lon: 7.3986, zoom: 17 });
});

test("bad links are ignored", () => {
  assert.equal(parseAt("abc"), null);
  assert.equal(parseAt("95,7"), null);
  assert.equal(parseAt("9.1"), null);
  assert.deepEqual(parseAt("9.1,7.2"), { lat: 9.1, lon: 7.2, zoom: null });
});
