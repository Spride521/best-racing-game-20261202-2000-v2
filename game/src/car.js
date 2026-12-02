// Dustline GP car physics. Fixed 1/60 s steps, two substeps per update so the
// closing speed of two cars stays below a car diameter (no tunnelling).
// Velocity is kept as forward/lateral components against the car's heading:
// rolling resistance (0.22) applies on every surface, grass adds drag, the
// kerb is a soft wall, and car-car contact is an impulse with restitution.

import { clamp, wrap } from './rng.js';
import {
  TRACK_LENGTH, TRACK_HALF_WIDTH, GATE_COUNT, BOOST_PADS, PICKUPS,
  PICKUP_RESPAWN, nearest, bendAhead, pointAt,
} from './track.js';

export const TOTAL_LAPS = 4;
const DT = 1 / 60;
const GATE = TRACK_LENGTH / GATE_COUNT;
const CAR_RADIUS = 19;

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
    this.u = gridS; // unwrapped arc-length progress
    this.prevS = wrap(gridS, TRACK_LENGTH);
    this.hint = 0;
    this.nitro = 0;
    this.boostTimer = 0;
    this.nitroTimer = 0;
    this.lastPadId = -1;
    this.drifting = false;
    this.offTrack = false;
    this.skids = [];
    this.smoke = [];
    this.near = null;
  }

  get speed() {
    return Math.hypot(this.vx, this.vy);
  }

  // Ranking progress: unwrapped arc length (finished cars sort by time).
  get progress() {
    return this.u;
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
        this.started = true;
        this.nextGate = 1;
        this.gatesDone = false;
      } else if (this.nextGate === 0 && this.gatesDone) {
        this.lap += 1;
        this.gatesDone = false;
        this.nextGate = 1;
        if (this.lap >= TOTAL_LAPS) {
          this.finished = true;
          this.finishTime = t;
        }
      }
    } else if (k === this.nextGate) {
      this.nextGate = (this.nextGate + 1) % GATE_COUNT;
      if (k === GATE_COUNT - 1) this.gatesDone = true;
    }
  }

  onGateBackward(k) {
    // No `started` guard: a car can hold nextGate > 1 without having
    // crossed the line (e.g. after a mid-track teleport), and the revoke
    // must still apply. The k === 0 branch below handles the un-start case.
    if (this.finished) return;
    const prev = (this.nextGate - 1 + GATE_COUNT) % GATE_COUNT;
    if (k !== prev) return;
    this.nextGate = k;
    if (k === GATE_COUNT - 1) this.gatesDone = false;
    if (k === 0) {
      if (this.lap > 0) {
        this.lap -= 1;
        this.gatesDone = true;
      } else {
        // Reversed back over the start line before lap 1: un-start.
        this.started = false;
        this.nextGate = 1;
        this.gatesDone = false;
      }
    }
  }

  // Process gate-boundary crossings between prevU and newU inside this step.
  checkCrossings(prevU, newU, tPrev, dt) {
    if (newU > prevU) {
      const m0 = Math.floor(prevU / GATE);
      const m1 = Math.floor(newU / GATE);
      for (let m = m0 + 1; m <= m1; m++) {
        const k = ((m % GATE_COUNT) + GATE_COUNT) % GATE_COUNT;
        const frac = (m * GATE - prevU) / (newU - prevU);
        this.onGateForward(k, tPrev + frac * dt);
        if (this.finished) return;
      }
    } else if (newU < prevU) {
      const m0 = Math.floor(prevU / GATE);
      const m1 = Math.floor(newU / GATE);
      for (let m = m0; m > m1; m--) {
        const k = ((m % GATE_COUNT) + GATE_COUNT) % GATE_COUNT;
        this.onGateBackward(k);
      }
    }
  }

  // Straight ahead? Shared nitro rule for player and AI: never burn nitro
  // into a bend. Returns true when the next 260 px barely turns.
  straightAhead() {
    return bendAhead(this.u, 260).turn < 0.4;
  }

  tryNitro() {
    if (this.nitro <= 0) return false;
    if (this.nitroTimer > 0 || this.boostTimer > 0) return false;
    if (!this.straightAhead()) return false;
    this.nitro -= 1;
    this.nitroTimer = 1.6;
    return true;
  }

  // One physics substep. `world` carries time, the other cars and an event
  // sink (world.events). Input: {throttle, brake, steer, handbrake, nitro}.
  substep(dt, input, world) {
    if (this.finished) {
      // Coast off the racing line with exponential decay; no collisions.
      this.vf *= Math.exp(-1.1 * dt);
      this.vl *= Math.exp(-4 * dt);
      const targetLat = 78;
      const latErr = targetLat - (this.near ? this.near.lateral : 0);
      this.angle += clamp(latErr * 0.002, -0.3, 0.3) * dt * Math.sign(this.vf || 1);
      this.integrate(dt);
      this.trackGate(dt, world);
      return;
    }

    const fx = Math.cos(this.angle);
    const fy = Math.sin(this.angle);
    const nx = -fy;
    const ny = fx;
    let vf = this.vx * fx + this.vy * fy;
    let vl = this.vx * nx + this.vy * ny;

    // Steering: authority grows with speed, fades near top speed; reversed
    // when rolling backwards.
    const steerAuthority = clamp(Math.abs(vf) / 150, 0, 1) * (1 - 0.32 * Math.abs(vf) / this.maxSpeed);
    const dir = vf < -5 ? -1 : 1;
    this.angle += input.steer * 2.7 * steerAuthority * dt * dir;
    this.steerVis += (input.steer - this.steerVis) * Math.min(1, dt * 10);

    const boostBonus = (this.boostTimer > 0 || this.nitroTimer > 0) ? 235 : 0;
    const top = this.maxSpeed * this.handicap + boostBonus;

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
    if (this.boostTimer > 0) this.boostTimer -= dt;
    if (this.nitroTimer > 0) this.nitroTimer -= dt;

    // Lateral grip: asphalt grips, grass slides, handbrake drifts.
    const grip = this.offTrack ? 4.2 : input.handbrake ? 1.5 : 9.5;
    vl *= Math.exp(-grip * dt);
    this.drifting = input.handbrake && Math.abs(vf) > 120;

    this.vx = fx * vf + nx * vl;
    this.vy = fy * vf + ny * vl;
    this.vf = vf;
    this.vl = vl;

    this.integrate(dt);
    this.trackGate(dt, world);
    this.kerb(dt);
    this.padsAndPickups(world);
  }

  integrate(dt) {
    this.x += this.vx * dt;
    this.y += this.vy * dt;
  }

  // Nearest-sample lookup, gate bookkeeping and off-track flag.
  trackGate(dt, world) {
    this.near = nearest(this.x, this.y, this.hint);
    this.hint = this.near.index;
    const prevU = this.u;
    let ds = this.near.s - this.prevS;
    if (ds > TRACK_LENGTH / 2) ds -= TRACK_LENGTH;
    if (ds < -TRACK_LENGTH / 2) ds += TRACK_LENGTH;
    this.u += ds;
    this.prevS = this.near.s;
    this.offTrack = Math.abs(this.near.lateral) > TRACK_HALF_WIDTH;
    this.checkCrossings(prevU, this.u, world.time, dt);
  }

  // Soft wall: scrub speed past the kerb, hard clamp far outside.
  kerb(dt) {
    if (!this.near) return;
    const lat = this.near.lateral;
    const a = Math.abs(lat);
    if (a > TRACK_HALF_WIDTH + 16 && a <= TRACK_HALF_WIDTH + 62) {
      this.vf *= Math.exp(-1.6 * dt);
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
      const nx = this.near.nx * sgn;
      const ny = this.near.ny * sgn;
      const out = this.vx * nx + this.vy * ny;
      if (out > 0) {
        this.vx -= nx * out;
        this.vy -= ny * out;
      }
      this.vf *= 0.995;
    }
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
    for (const pk of PICKUPS) {
      if (pk.taken) continue;
      let ds = s - pk.s;
      if (ds > TRACK_LENGTH / 2) ds -= TRACK_LENGTH;
      if (ds < -TRACK_LENGTH / 2) ds += TRACK_LENGTH;
      if (Math.abs(ds) < 34 && Math.abs(lat - pk.lat) < 34) {
        pk.taken = true;
        pk.respawnAt = world.time + PICKUP_RESPAWN;
        if (this.nitro < 3) this.nitro += 1;
        world.events.push({ type: 'pickup', car: this });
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

export function collideCars(cars, world) {
  for (let i = 0; i < cars.length; i++) {
    for (let j = i + 1; j < cars.length; j++) {
      const a = cars[i];
      const b = cars[j];
      if (a.finished || b.finished) continue;
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const d = Math.hypot(dx, dy);
      const min = CAR_RADIUS * 2;
      if (d >= min || d === 0) continue;
      const nx = dx / d;
      const ny = dy / d;
      const overlap = (min - d) / 2;
      a.x -= nx * overlap;
      a.y -= ny * overlap;
      b.x += nx * overlap;
      b.y += ny * overlap;
      const rvx = b.vx - a.vx;
      const rvy = b.vy - a.vy;
      const closing = rvx * nx + rvy * ny;
      if (closing < 0) {
        const impulse = -(1 + 0.35) * closing / 2;
        a.vx -= nx * impulse;
        a.vy -= ny * impulse;
        b.vx += nx * impulse;
        b.vy += ny * impulse;
        if (-closing > 130) {
          world.events.push({ type: 'collide', car: a, other: b, speed: -closing });
        }
      }
    }
  }
}
