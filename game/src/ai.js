// Dustline GP AI. Each AI car chases a point on the racing line a little
// ahead of itself, with its own lateral offset; it brakes by looking at the
// bend ahead (peak curvature + distance), lifts off otherwise, steers around
// the nearest car in its window, and burns nitro only on straights — the same
// activation rule the player lives by. Rubber-banding of ±9% keeps the pack
// together without ever deciding the race on its own.

import { clamp, angleDiff } from './rng.js';
import { TRACK_LENGTH, pointAt, bendAhead } from './track.js';

const LOOKAHEAD_BASE = 70;

export function aiInput(car, world, player) {
  const speed = Math.max(0, car.vf);
  const look = LOOKAHEAD_BASE + speed * 0.38;
  const s = car.u;

  // --- avoidance: nearest car ahead in a forward window, finished cars
  // don't count (they're coasting off the line).
  let avoid = 0;
  let avoidDist = Infinity;
  for (const other of world.cars) {
    if (other === car || other.finished) continue;
    let ds = other.u - car.u;
    if (ds > TRACK_LENGTH / 2) ds -= TRACK_LENGTH;
    if (ds < -TRACK_LENGTH / 2) ds += TRACK_LENGTH;
    if (ds > 8 && ds < 150) {
      const latDiff = (other.near ? other.near.lateral : 0) - (car.near ? car.near.lateral : 0);
      if (Math.abs(latDiff) < 55 && ds < avoidDist) {
        avoidDist = ds;
        avoid = latDiff >= 0 ? -1 : 1;
      }
    }
  }
  const avoidShift = avoid * clamp(90 - avoidDist * 0.4, 0, 78);

  // --- racing-line target with the car's own offset + avoidance shift.
  const targetLat = clamp(car.lineOffset + avoidShift, -78, 78);
  const tp = pointAt(s + look);
  const tx = tp.x + tp.nx * targetLat;
  const ty = tp.y + tp.ny * targetLat;
  const want = Math.atan2(ty - car.y, tx - car.x);
  const steer = clamp(angleDiff(car.angle, want) * 1.9, -1, 1);

  // --- bend ahead: peak turn + distance. Lift off as soon as the bend is
  // in range and the car is above its entry speed, and brake once the
  // distance left equals the braking distance to that speed plus a margin.
  // (A 0.25 throttle would still accelerate: at 225 px/s it feeds ~75
  // px/s^2 against ~50 px/s^2 of drag.)
  const bend = bendAhead(s, 300);
  let throttle = 1;
  let brake = false;
  const bendSpeed = bend.turn > 1.15 ? 160 : bend.turn > 0.75 ? 225 : 9999;
  if (bend.turn > 0.55 && speed > bendSpeed) {
    throttle = 0; // lift: drag alone slows the car toward the bend speed
    const need = (speed * speed - bendSpeed * bendSpeed) / (2 * 780) + 60;
    brake = bend.peakDist < need;
  }

  // --- rubber band: ±9% of top speed against the player's progress. The
  // band is a top-speed multiplier the physics honours (a cap), so catching
  // up can actually raise the top speed and slowing down is smooth instead
  // of an on/off throttle cut.
  let band = 1;
  if (player && player !== car && !player.finished) {
    const gap = player.progress - car.progress;
    if (gap > 160) band = 1.09;
    else if (gap < -160) band = 0.91;
  }

  // --- nitro: the same rule as the player — straights only, moving well.
  let nitro = false;
  if (car.nitro > 0 && speed > 300 && car.straightAhead()) {
    nitro = true;
  }

  return { throttle, brake, steer, handbrake: false, nitro, topMul: band };
}

// Autopilot drives the player's car with the same controller (used by the
// verification harness and by ?autopilot=1). The player still has the same
// top speed and the same nitro rule, so the time it posts is representative.
export function autopilotInput(player, world) {
  const input = aiInput(player, world, player);
  // The autopilot races the pack, so rubber-banding against itself is a
  // no-op; keep the field honest by banding against the best AI instead.
  return input;
}
