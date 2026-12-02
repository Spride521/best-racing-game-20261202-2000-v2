// Dustline GP track: a closed Catmull-Rom spline through 13 hand-placed control
// points — a long bottom straight, a tight right hairpin, S-bends across the
// top, and a fast left sweeper. The track is sampled into a dense polyline;
// every car, gate, boost pad and pickup is located by arc length along it.

import { clamp, wrap } from './rng.js';

export const TRACK_HALF_WIDTH = 95;
export const GATE_COUNT = 8;

// Control points in world coordinates (y grows downward). The loop runs
// clockwise: start/finish sits on the bottom straight, cars head right.
const CONTROL = [
  [320, 1420], [900, 1470], [1520, 1440], [2050, 1360], [2330, 1140],
  [2310, 820], [2060, 610], [1700, 720], [1400, 520], [1020, 560],
  [720, 720], [470, 960], [360, 1220],
];

const SAMPLES = 800;

function catmull(p0, p1, p2, p3, t) {
  const t2 = t * t;
  const t3 = t2 * t;
  return 0.5 * (
    2 * p1 +
    (-p0 + p2) * t +
    (2 * p0 - 5 * p1 + 4 * p2 - p3) * t2 +
    (-p0 + 3 * p1 - 3 * p2 + p3) * t3
  );
}

function buildSamples() {
  const n = CONTROL.length;
  const pts = [];
  for (let i = 0; i < n; i++) {
    const p0 = CONTROL[(i - 1 + n) % n];
    const p1 = CONTROL[i];
    const p2 = CONTROL[(i + 1) % n];
    const p3 = CONTROL[(i + 2) % n];
    const steps = Math.ceil(SAMPLES / n);
    for (let j = 0; j < steps; j++) {
      const t = j / steps;
      pts.push({
        x: catmull(p0[0], p1[0], p2[0], p3[0], t),
        y: catmull(p0[1], p1[1], p2[1], p3[1], t),
      });
    }
  }
  // Cumulative arc length and tangent angle per sample.
  let len = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    a.seg = Math.hypot(b.x - a.x, b.y - a.y);
    a.cum = len;
    len += a.seg;
  }
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    a.angle = Math.atan2(b.y - a.y, b.x - a.x);
    // Unit normal (left of travel direction).
    a.nx = -Math.sin(a.angle);
    a.ny = Math.cos(a.angle);
  }
  return { points: pts, length: len };
}

const { points, length: LENGTH } = buildSamples();

export const TRACK_LENGTH = LENGTH;
export const TRACK_POINTS = points;

// World bounds, for the camera clamp and the minimap.
export const WORLD = { x0: 180, y0: 340, x1: 2520, y1: 1650 };

// Point on the centreline at arc length s (wrapped).
export function pointAt(s) {
  const w = wrap(s, TRACK_LENGTH);
  // Binary search over cumulative lengths.
  let lo = 0;
  let hi = points.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (points[mid].cum <= w) lo = mid;
    else hi = mid - 1;
  }
  const a = points[lo];
  const b = points[(lo + 1) % points.length];
  const f = a.seg > 0 ? clamp((w - a.cum) / a.seg, 0, 1) : 0;
  return {
    x: a.x + (b.x - a.x) * f,
    y: a.y + (b.y - a.y) * f,
    angle: a.angle,
    nx: a.nx,
    ny: a.ny,
    index: lo,
  };
}

// Nearest sample to (x, y), searching a window around a hint index and
// falling back to a full scan when the hint is stale (e.g. after a teleport).
export function nearest(x, y, hint) {
  let best = -1;
  let bestD = Infinity;
  const scan = (from, to) => {
    for (let i = from; i < to; i++) {
      const p = points[((i % points.length) + points.length) % points.length];
      const dx = p.x - x;
      const dy = p.y - y;
      const d = dx * dx + dy * dy;
      if (d < bestD) {
        bestD = d;
        best = ((i % points.length) + points.length) % points.length;
      }
    }
  };
  if (Number.isFinite(hint)) {
    scan(hint - 60, hint + 60);
    // If the hint window found nothing close, the car is far off the line.
    if (bestD > 120 * 120) {
      best = -1;
      bestD = Infinity;
      scan(0, points.length);
    }
  } else {
    scan(0, points.length);
  }
  const p = points[best];
  // Signed lateral offset: positive = left of travel direction.
  const dx = x - p.x;
  const dy = y - p.y;
  const lateral = dx * p.nx + dy * p.ny;
  const along = dx * Math.cos(p.angle) + dy * Math.sin(p.angle);
  return {
    index: best,
    s: wrap(p.cum + along, TRACK_LENGTH),
    lateral,
    dist: Math.sqrt(bestD),
    // The nearest centreline sample itself (kerb soft-wall needs it).
    x: p.x,
    y: p.y,
    nx: p.nx,
    ny: p.ny,
    angle: p.angle,
  };
}

// Arc length of checkpoint gate k (0 = start/finish).
export function gateS(k) {
  return (k * TRACK_LENGTH) / GATE_COUNT;
}

// Cumulative signed turn (radians) over the next `dist` px from arc length s,
// plus the distance to the sharpest bend in that window. Used by AI braking.
export function bendAhead(s, dist) {
  const step = TRACK_LENGTH / points.length;
  let cum = 0;
  let peak = 0;
  let peakDist = dist;
  let prev = pointAt(s).angle;
  let d = 0;
  while (d < dist) {
    d += step * 4;
    const a = pointAt(s + d).angle;
    let da = a - prev;
    if (da > Math.PI) da -= Math.PI * 2;
    if (da < -Math.PI) da += Math.PI * 2;
    prev = a;
    cum += Math.abs(da);
    if (Math.abs(da) > peak) {
      peak = Math.abs(da);
      peakDist = d;
    }
  }
  return { turn: cum, peakDist, peak };
}

// Boost pads: cyan chevron zones, ±60 px along the track, half-width 58.
export const BOOST_PADS = [
  { id: 0, s: TRACK_LENGTH * 0.16, lat: 0 },
  { id: 1, s: TRACK_LENGTH * 0.47, lat: -30 },
  { id: 2, s: TRACK_LENGTH * 0.74, lat: 25 },
];

// Nitro pickup cans, placed off the racing line so grabbing one costs a line.
export const PICKUPS = [
  { id: 0, s: TRACK_LENGTH * 0.07, lat: 55 },
  { id: 1, s: TRACK_LENGTH * 0.30, lat: -58 },
  { id: 2, s: TRACK_LENGTH * 0.58, lat: 58 },
  { id: 3, s: TRACK_LENGTH * 0.88, lat: -55 },
];

export const PICKUP_RESPAWN = 12; // seconds before a taken can comes back
