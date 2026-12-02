// Dustline GP car physics. Fixed 1/60 s steps, two substeps per update so the
// closing speed of two cars stays below a car diameter (no tunnelling).
// Velocity is kept as forward/lateral components against the car's heading:
// rolling resistance (0.22) applies on every surface, grass adds drag, the
// kerb is a soft wall, and car-car contact is an impulse with restitution.

import { clamp, wrap } from './rng.js';
import {
  TRACK_LENGTH, TRACK_HALF_WIDTH, GATE_COUNT, BOOST_PADS, PICKUPS,
  PICKUP_RESPAWN, nearest, bendAhead, pointAt, gateS,
} from './track.js';

export const TOTAL_LAPS = 4;
const DT = 1 / 60;
const GATE = TRACK_LENGTH / GATE_COUNT;
const NITRO_DURATION = 1.0; // seconds of boost per charge
const NITRO_CHECK_DIST = 650; // px of straight the boost must fit into
const NITRO_MIN_SPEED = 120; // px/s of forward motion required to burn one

export class Car {
  constructor(opts) {
    this.name = opts.name;
    this.color = opts.color;
    this.body = opts.body; // 'f1' | 'sedan' | 'hatch' | 'pickup' | 'coupe'
    this.isPlayer = !!opts.isPlayer;
    this.maxSpeed = opts.maxSpeed;
    this.accel = opts.accel;
    this.handicap = opts.handicap ?? 1;
    this.lineOffset = opts.lineOffset ?? 0; // AI racing-line offset
    this.x = 0; this.y = 0; this.angle = 0;
    this.vx = 0; this.vy = 0;
    this.steerVis = 0; // smoothed steering, for the drawn front wheels
    this.reset(0);
  }

  reset(gridS) {
    this.gridS = gridS;
    this.x = 0; this.y = 0; this.angle = 0;
    this.vx = 0; this.vy = 0;
    this.vf = 0; this.vl = 0;
    this.brakeHold = 0;
    this.lap = 0; // completed laps
    this.nextGate = 1;
    this.gatesDone = false;
    this.started = false;
    this.finished = false;
    this.finishTime = 0;
    // Lap timing lives here, owned by the same state machine that awards
    // and revokes laps: a revoked lap pops its time back off, so a
    // re-completed lap never inherits the old split.
    this.lapTimes = [];
    this.lapStartTime = 0;
    // Stack of the state-changing gate crossings, most recent last: a
    // backward crossing only undoes the crossing on top of the stack, so a
    // line crossing that earned nothing can never erase a lap or a start.
    this.gateStack = [];
    this.u = gridS; // unwrapped arc-length progress
    this.prevS = wrap(gridS, TRACK_LENGTH);
    this.hint = 0;
    this.nitro = 0;
    this.boostTimer = 0;
    this.nitroTimer = 0;
    this.lastPadId = -1;
    this.pickupClaim = null; // pickup this car wants, resolved after the move
    this.drifting = false;
    this.offTrack = false;
    this.skids = [];
    this.smoke = [];
    this.near = null;
  }

  get speed() {
    return Math.hypot(this.vx, this.vy);
  }

  // Ranking progress, anchored to the validated checkpoints: the lap and
  // the gates the car has actually passed, plus its fraction through the
  // current gate segment. A car that has cut across grass past a gate line
  // without crossing it on the road is capped at that gate, never ahead.
  // Before the start the raw (negative) arc position orders the grid.
  get progress() {
    if (!this.started) return this.u;
    const seg = (this.nextGate - 1 + GATE_COUNT) % GATE_COUNT;
    const base = this.lap * TRACK_LENGTH + seg * GATE;
    const segStart = seg * GATE;
    const uInLap = wrap(this.u, TRACK_LENGTH);
    const frac = clamp((uInLap - segStart) / GATE, 0, 1);
    return base + frac * GATE;
  }

  get displayLap() {
    return Math.min(this.lap + 1, TOTAL_LAPS);
  }

  // Place the car on the grid: s is behind the start line, lat is lateral.
  placeAt(s, lat, angle) {
    const p = this.nearAt(s);
    this.x = p.x + p.nx * lat;
    this.y = p.y + p.ny * lat;
    this.angle = angle;
    this.u = s;
    this.prevS = wrap(s, TRACK_LENGTH);
    this.hint = p.index;
  }

  nearAt(s) {
    return pointAt(s);
  }

  onGateForward(k, t) {
    if (this.finished) return;
    if (k === 0) {
      if (!this.started) {
        // First valid start-line crossing: the first lap clock starts here
        // (the race clock still starts at GO).
        this.started = true;
        this.nextGate = 1;
        this.gatesDone = false;
        this.lapStartTime = t;
        this.gateStack.push({ kind: 'start' });
      } else if (this.nextGate === 0 && this.gatesDone) {
        const lapTime = t - this.lapStartTime;
        this.lapTimes.push(lapTime);
        this.lapStartTime = t;
        this.lap += 1;
        this.gatesDone = false;
        this.nextGate = 1;
        this.gateStack.push({ kind: 'lap', lapTime });
        if (this.lap >= TOTAL_LAPS) {
          this.finished = true;
          this.finishTime = t;
        }
      } else {
        this.noteNoop(0);
      }
    } else if (k === this.nextGate) {
      this.nextGate = (this.nextGate + 1) % GATE_COUNT;
      if (k === GATE_COUNT - 1) this.gatesDone = true;
      this.gateStack.push({ kind: 'gate', k });
    } else {
      this.noteNoop(k);
    }
  }

  // A crossing that changed nothing still goes on the stack, so a later
  // backward crossing cancels it instead of reaching back to erase a lap
  // or a start the forward crossing never earned. Repeated no-ops of the
  // same gate collapse into one record.
  noteNoop(k) {
    const top = this.gateStack[this.gateStack.length - 1];
    if (top && top.kind === 'noop' && top.k === k) return;
    this.gateStack.push({ kind: 'noop', k });
  }

  onGateBackward(k) {
    // Only the crossing on top of the stack can be undone: a backward
    // crossing of a gate whose forward crossing earned nothing cancels
    // that crossing and changes nothing, so a lap or a start is never
    // erased by accident.
    if (this.finished) return;
    const top = this.gateStack[this.gateStack.length - 1];
    if (!top) return;
    if (top.kind === 'noop' && top.k === k) {
      this.gateStack.pop();
      return;
    }
    if (top.kind === 'gate' && top.k === k) {
      this.gateStack.pop();
      this.nextGate = k;
      if (k === GATE_COUNT - 1) this.gatesDone = false;
    } else if (k === 0 && top.kind === 'start') {
      this.gateStack.pop();
      this.started = false;
      this.nextGate = 1;
      this.gatesDone = false;
      this.lapStartTime = 0;
    } else if (k === 0 && top.kind === 'lap') {
      this.gateStack.pop();
      this.lap -= 1;
      this.gatesDone = true;
      this.nextGate = 0;
      const popped = this.lapTimes.pop();
      this.lapStartTime -= popped ?? top.lapTime;
    }
  }

  // Swept crossing of the finite, oriented checkpoint line for gate k:
  // the segment across the road at that gate, half-width + 10 px. A car
  // off the road past the end of the line does not cross it. Returns the
  // crossing fraction along p0->p1 and the direction, or null.
  gateCrossing(k, x0, y0, x1, y1) {
    const c = pointAt(gateS(k));
    const tx = Math.cos(c.angle);
    const ty = Math.sin(c.angle);
    const d0 = (x0 - c.x) * tx + (y0 - c.y) * ty;
    const d1 = (x1 - c.x) * tx + (y1 - c.y) * ty;
    if (d0 === d1) return null;
    let dir = 0;
    if (d0 < 0 && d1 >= 0) dir = 1;
    else if (d0 >= 0 && d1 < 0) dir = -1;
    else return null;
    const frac = -d0 / (d1 - d0);
    if (frac < 0 || frac > 1) return null;
    const cx = x0 + (x1 - x0) * frac;
    const cy = y0 + (y1 - y0) * frac;
    const lat = (cx - c.x) * c.nx + (cy - c.y) * c.ny;
    if (Math.abs(lat) > TRACK_HALF_WIDTH + 10) return null;
    return { frac, dir };
  }

  // Gate-boundary crossings along the car's movement this step, in the
  // order they were crossed, with interpolated crossing times. `t0` is the
  // time at the start of the movement and `dt` its duration.
  checkGateCrossings(x0, y0, x1, y1, t0, dt) {
    if (this.finished) return;
    if (x0 === x1 && y0 === y1) return;
    const hits = [];
    for (let k = 0; k < GATE_COUNT; k++) {
      const hit = this.gateCrossing(k, x0, y0, x1, y1);
      if (hit) hits.push({ k, frac: hit.frac, dir: hit.dir });
    }
    hits.sort((a, b) => a.frac - b.frac);
    for (const h of hits) {
      if (h.dir > 0) this.onGateForward(h.k, t0 + h.frac * dt);
      else this.onGateBackward(h.k);
      if (this.finished) return;
    }
  }

  // Straight ahead? Shared nitro rule for player and AI: the whole boost
  // has to fit on a straight — the next NITRO_CHECK_DIST px barely turn.
  // (On the main straight the turn over that window is 0.09-0.30.)
  straightAhead() {
    return bendAhead(this.u, NITRO_CHECK_DIST).turn < 0.5;
  }

  // May this car burn a nitro charge right now? Forward motion required,
  // no boost already running, and the whole boost must fit on a straight.
  nitroOk() {
    return this.nitro > 0 && this.vf > NITRO_MIN_SPEED &&
      this.nitroTimer <= 0 && this.boostTimer <= 0 && this.straightAhead();
  }

  tryNitro() {
    if (!this.nitroOk()) return false;
    this.nitro -= 1;
    this.nitroTimer = NITRO_DURATION;
    return true;
  }

  // One physics substep. `world` carries time, the other cars and an event
  // sink (world.events). Input: {throttle, brake, steer, handbrake, nitro,
  // topMul}: topMul scales this car's top speed (the AI rubber band).
  substep(dt, input, world) {
    const x0 = this.x;
    const y0 = this.y;
    if (this.finished) {
      // Coast off the racing line with exponential decay; no collisions.
      // The decay acts on the world-space velocity, so the car really
      // slows and steers off the line instead of keeping its old speed.
      const fx0 = Math.cos(this.angle);
      const fy0 = Math.sin(this.angle);
      const nx0 = -fy0;
      const ny0 = fx0;
      let vf = this.vx * fx0 + this.vy * fy0;
      let vl = this.vx * nx0 + this.vy * ny0;
      vf *= Math.exp(-1.1 * dt);
      vl *= Math.exp(-4 * dt);
      const targetLat = 78;
      const latErr = targetLat - (this.near ? this.near.lateral : 0);
      this.angle += clamp(latErr * 0.002, -0.3, 0.3) * dt * Math.sign(vf || 1);
      const fx1 = Math.cos(this.angle);
      const fy1 = Math.sin(this.angle);
      const nx1 = -fy1;
      const ny1 = fx1;
      this.vx = fx1 * vf + nx1 * vl;
      this.vy = fy1 * vf + ny1 * vl;
      this.vf = vf;
      this.vl = vl;
      this.integrate(dt);
      this.trackGate(dt, world, x0, y0);
      return;
    }

    const fx = Math.cos(this.angle);
    const fy = Math.sin(this.angle);
    const nx = -fy;
    const ny = fx;
    let vf = this.vx * fx + this.vy * fy;
    let vl = this.vx * nx + this.vy * ny;

    // Steering: authority grows with speed, fades near top speed; reversed
    // when rolling backwards. The fade is capped at the car's own top
    // speed, so a boost does not collapse the steering authority.
    const steerAuthority = clamp(Math.abs(vf) / 150, 0, 1) *
      (1 - 0.32 * Math.min(Math.abs(vf) / this.maxSpeed, 1));
    const dir = vf < -5 ? -1 : 1;
    this.angle += input.steer * 2.7 * steerAuthority * dt * dir;
    this.steerVis += (input.steer - this.steerVis) * Math.min(1, dt * 10);

    const boostBonus = (this.boostTimer > 0 || this.nitroTimer > 0) ? 235 : 0;
    const top = this.maxSpeed * this.handicap * (input.topMul ?? 1) + boostBonus;

    if (input.throttle > 0 && vf < top) {
      vf += this.accel * input.throttle * dt * (this.boostTimer > 0 || this.nitroTimer > 0 ? 1.35 : 1);
      if (vf > top) vf = top;
    }
    if (input.brake) {
      if (vf > 6) {
        vf -= 780 * dt;
        if (vf < 0) vf = 0;
        this.brakeHold = 0;
      } else {
        // Hold the brake 0.3 s before reverse engages.
        this.brakeHold += dt;
        if (this.brakeHold > 0.3) {
          vf -= 420 * dt;
          if (vf < -205) vf = -205;
        }
      }
    } else {
      this.brakeHold = 0;
    }

    // Rolling resistance, every surface.
    vf *= Math.exp(-0.22 * dt);
    // Grass drag.
    if (this.offTrack) vf *= Math.exp(-1.35 * dt);
    // Boost timers only run down while the car is moving forward: a stop
    // or a reverse does not burn a charge away.
    if (vf > 0) {
      if (this.boostTimer > 0) this.boostTimer -= dt;
      if (this.nitroTimer > 0) this.nitroTimer -= dt;
    }

    // Lateral grip: asphalt grips, grass slides, handbrake drifts.
    const grip = this.offTrack ? 4.2 : input.handbrake ? 1.5 : 9.5;
    vl *= Math.exp(-grip * dt);
    this.drifting = input.handbrake && Math.abs(vf) > 120;

    this.vx = fx * vf + nx * vl;
    this.vy = fy * vf + ny * vl;
    this.vf = vf;
    this.vl = vl;

    this.integrate(dt);
    this.trackGate(dt, world, x0, y0);
    this.kerb(dt);
    this.padsAndPickups(world);
  }

  integrate(dt) {
    this.x += this.vx * dt;
    this.y += this.vy * dt;
  }

  // Nearest-sample lookup, gate bookkeeping and off-track flag. The gate
  // check runs on the car's swept movement this substep (x0,y0 -> now),
  // not on a projection jump.
  trackGate(dt, world, x0, y0) {
    this.near = nearest(this.x, this.y, this.hint);
    this.hint = this.near.index;
    let ds = this.near.s - this.prevS;
    if (ds > TRACK_LENGTH / 2) ds -= TRACK_LENGTH;
    if (ds < -TRACK_LENGTH / 2) ds += TRACK_LENGTH;
    this.u += ds;
    this.prevS = this.near.s;
    this.offTrack = Math.abs(this.near.lateral) > TRACK_HALF_WIDTH;
    this.checkGateCrossings(x0, y0, this.x, this.y, world.time, dt);
  }

  // Refresh the derived forward/lateral speeds from the world velocity
  // (authoritative) after anything that rewrote vx/vy directly.
  syncSpeed() {
    const fx = Math.cos(this.angle);
    const fy = Math.sin(this.angle);
    const nx = -fy;
    const ny = fx;
    this.vf = this.vx * fx + this.vy * fy;
    this.vl = this.vx * nx + this.vy * ny;
  }

  // Soft wall: scrub speed past the kerb, hard clamp far outside. The
  // scrub acts on the world velocity (authoritative) and the derived
  // speeds are refreshed, so the penalty survives into the next substep.
  kerb(dt) {
    if (!this.near) return;
    const lat = this.near.lateral;
    const a = Math.abs(lat);
    const fx = Math.cos(this.angle);
    const fy = Math.sin(this.angle);
    const nx = -fy;
    const ny = fx;
    let vf = this.vx * fx + this.vy * fy;
    let vl = this.vx * nx + this.vy * ny;
    if (a > TRACK_HALF_WIDTH + 16 && a <= TRACK_HALF_WIDTH + 62) {
      vf *= Math.exp(-1.6 * dt);
      // Gentle push back toward the asphalt.
      const sgn = lat > 0 ? 1 : -1;
      this.x -= this.near.nx * sgn * 26 * dt;
      this.y -= this.near.ny * sgn * 26 * dt;
    } else if (a > TRACK_HALF_WIDTH + 62) {
      const sgn = lat > 0 ? 1 : -1;
      const target = TRACK_HALF_WIDTH + 62;
      this.x = this.near.x + this.near.nx * sgn * target;
      this.y = this.near.y + this.near.ny * sgn * target;
      // Kill the outward velocity component.
      const ox = this.near.nx * sgn;
      const oy = this.near.ny * sgn;
      const out = this.vx * ox + this.vy * oy;
      if (out > 0) {
        this.vx -= ox * out;
        this.vy -= oy * out;
      }
      vf = this.vx * fx + this.vy * fy;
      vl = this.vx * nx + this.vy * ny;
      vf *= 0.995;
    }
    this.vx = fx * vf + nx * vl;
    this.vy = fy * vf + ny * vl;
    this.vf = vf;
    this.vl = vl;
  }

  padsAndPickups(world) {
    if (!this.near) return;
    const s = this.near.s;
    const lat = this.near.lateral;
    let onPad = false;
    for (const pad of BOOST_PADS) {
      let ds = s - pad.s;
      if (ds > TRACK_LENGTH / 2) ds -= TRACK_LENGTH;
      if (ds < -TRACK_LENGTH / 2) ds += TRACK_LENGTH;
      if (Math.abs(ds) < 60 && Math.abs(lat - pad.lat) < 58) {
        onPad = true;
        if (pad.id !== this.lastPadId) {
          this.lastPadId = pad.id;
          if (this.boostTimer <= 0 && this.nitroTimer <= 0) {
            this.boostTimer = 1.1;
            world.events.push({ type: 'boost', car: this });
          }
        }
      }
    }
    if (!onPad) this.lastPadId = -1;
    // Pickups are only claimed, never taken here: claims are resolved
    // after every car has moved, closest car first, and a full car (3
    // charges) does not consume a can.
    this.pickupClaim = null;
    for (const pk of PICKUPS) {
      if (pk.taken) continue;
      let ds = s - pk.s;
      if (ds > TRACK_LENGTH / 2) ds -= TRACK_LENGTH;
      if (ds < -TRACK_LENGTH / 2) ds += TRACK_LENGTH;
      if (Math.abs(ds) < 34 && Math.abs(lat - pk.lat) < 34) {
        if (this.nitro < 3) this.pickupClaim = pk;
      }
    }
  }

  // Leave skid marks / smoke while drifting or sliding hard.
  leaveMarks(world) {
    if (this.drifting || Math.abs(this.vl) > 110) {
      const bx = this.x - Math.cos(this.angle) * 16;
      const by = this.y - Math.sin(this.angle) * 16;
      this.skids.push({ x: bx, y: by, a: this.angle, life: 1 });
      if (this.skids.length > 220) this.skids.shift();
      if (world.rng() < 0.5) {
        this.smoke.push({ x: bx, y: by, life: 1, r: 5 + world.rng() * 6 });
        if (this.smoke.length > 60) this.smoke.shift();
      }
    }
    for (const m of this.skids) m.life -= 0.004;
    for (const s of this.smoke) s.life -= 0.03;
    this.skids = this.skids.filter((m) => m.life > 0);
    this.smoke = this.smoke.filter((s) => s.life > 0);
  }
}

// Resolve the pickup claims of one substep, after every car has moved:
// among the cars that entered a can's radius, the closest one takes it, so
// the outcome no longer depends on roster order.
export function resolvePickups(cars, world) {
  for (const pk of PICKUPS) {
    if (pk.taken) continue;
    const cp = pointAt(pk.s);
    const cx = cp.x + cp.nx * pk.lat;
    const cy = cp.y + cp.ny * pk.lat;
    let best = null;
    let bestD = Infinity;
    for (const car of cars) {
      if (car.pickupClaim !== pk) continue;
      const d = Math.hypot(car.x - cx, car.y - cy);
      if (d < bestD) {
        bestD = d;
        best = car;
      }
    }
    if (best) {
      pk.taken = true;
      pk.respawnAt = world.time + PICKUP_RESPAWN;
      best.nitro += 1;
      world.events.push({ type: 'pickup', car: best });
    }
  }
  for (const car of cars) car.pickupClaim = null;
}

// Car-car contact. Each car is a rectangle, half-length 24 (nose/tail) by
// half-width 11: the contact distance along the centre axis is each car's
// support extent in that direction, so noses can no longer visibly overlap
// before contact registers, and side-by-side cars can still run close.
// `before` holds the pre-substep positions: the closest approach of the two
// centres during the substep is also tested, so a fast grazing contact
// cannot slip between the two endpoint checks.
export function collideCars(cars, world, before) {
  const extent = (car, nx, ny) => {
    const fx = Math.cos(car.angle);
    const fy = Math.sin(car.angle);
    const sx = -fy;
    const sy = fx;
    return 24 * Math.abs(nx * fx + ny * fy) + 11 * Math.abs(nx * sx + ny * sy);
  };
  for (let i = 0; i < cars.length; i++) {
    for (let j = i + 1; j < cars.length; j++) {
      const a = cars[i];
      const b = cars[j];
      if (a.finished || b.finished) continue;
      const ax0 = before ? before[i].x : a.x;
      const ay0 = before ? before[i].y : a.y;
      const bx0 = before ? before[j].x : b.x;
      const by0 = before ? before[j].y : b.y;
      // Closest approach of the centres during the substep.
      const rx0 = bx0 - ax0;
      const ry0 = by0 - ay0;
      const rvx = (b.x - a.x) - rx0;
      const rvy = (b.y - a.y) - ry0;
      const denom = rvx * rvx + rvy * rvy;
      let t = denom > 0 ? -(rx0 * rvx + ry0 * rvy) / denom : 0;
      t = clamp(t, 0, 1);
      // Overlap at the end positions, or at the closest approach.
      let hit = false;
      let nx = 0;
      let ny = 0;
      const samples = [
        [a.x, a.y, b.x, b.y],
        [ax0 + (a.x - ax0) * t, ay0 + (a.y - ay0) * t,
         bx0 + (b.x - bx0) * t, by0 + (b.y - by0) * t],
      ];
      for (const [px, py, qx, qy] of samples) {
        const dx = qx - px;
        const dy = qy - py;
        const d = Math.hypot(dx, dy);
        let ux;
        let uy;
        if (d < 0.001) {
          // Coincident centres: fall back to the heading difference.
          ux = Math.cos(a.angle) - Math.cos(b.angle);
          uy = Math.sin(a.angle) - Math.sin(b.angle);
          const m = Math.hypot(ux, uy);
          if (m < 0.001) {
            ux = 1;
            uy = 0;
          } else {
            ux /= m;
            uy /= m;
          }
        } else {
          ux = dx / d;
          uy = dy / d;
        }
        const min = extent(a, ux, uy) + extent(b, ux, uy);
        if (d < min) {
          hit = true;
          nx = ux;
          ny = uy;
          break;
        }
      }
      if (!hit) continue;
      // Resolve at the end positions along the centre axis.
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const d = Math.hypot(dx, dy);
      if (d >= 0.001) {
        nx = dx / d;
        ny = dy / d;
      }
      const minEnd = extent(a, nx, ny) + extent(b, nx, ny);
      const push = Math.max(0, (minEnd - d) / 2);
      a.x -= nx * push;
      a.y -= ny * push;
      b.x += nx * push;
      b.y += ny * push;
      const rvx2 = b.vx - a.vx;
      const rvy2 = b.vy - a.vy;
      const closing = rvx2 * nx + rvy2 * ny;
      if (closing < 0) {
        const impulse = -(1 + 0.35) * closing / 2;
        a.vx -= nx * impulse;
        a.vy -= ny * impulse;
        b.vx += nx * impulse;
        b.vy += ny * impulse;
        a.syncSpeed();
        b.syncSpeed();
        if (-closing > 130) {
          world.events.push({ type: 'collide', car: a, other: b, speed: -closing });
        }
      }
    }
  }
}
