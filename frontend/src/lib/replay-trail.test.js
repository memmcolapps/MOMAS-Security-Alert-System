import assert from "node:assert/strict";
import test from "node:test";
import { routePieces, updateTrail } from "./replay-trail.js";

function line() {
  return { pieces: [], writes: 0, setLatLngs(pieces) { this.pieces = pieces; this.writes++; } };
}

const path = Array.from({ length: 400 }, (_, i) => ({ lat: i / 100, lon: 3, t: i * 1000, jump: i === 128 || i === 300 }));

// Compare the segments drawn, ignoring the shared endpoint between lines.
function segments(pieces) {
  return pieces.flatMap((piece) => piece.slice(1).map((point, i) => [piece[i], point]));
}

test("full trails reuse history and preserve jumps across seeks and mode changes", () => {
  const trail = { history: line(), tip: line() };
  for (const [time, since] of [[270500], [271500], [350000], [128000], [127500], [301500, 297000], [390000], [0], [-1], [500000]]) {
    const here = { lat: time / 100000, lon: 3 };
    updateTrail(trail, path, time, here, since);
    const visible = path.filter((p) => p.t <= time && (since == null || p.t >= since));
    const next = path.find((p) => p.t > time);
    if (next && !next.jump && visible.length) visible.push(here);
    assert.deepEqual(segments([...trail.history.pieces, ...trail.tip.pieces]), segments(routePieces(visible)));
    if (time === 271500) assert.equal(trail.history.writes, 1);
  }
});

test("tail includes duplicate cutoff fixes and clears when no point is visible", () => {
  const trail = { history: line(), tip: line() };
  const points = [path[0], path[1], { ...path[2], t: 1000 }, path[3]];
  updateTrail(trail, points, 3000, null, 1000);
  assert.deepEqual(trail.tip.pieces, [[[0.01, 3], [0.02, 3], [0.03, 3]]]);
  updateTrail(trail, points, 5000, null, 4000);
  assert.deepEqual(trail.tip.pieces, []);
});
