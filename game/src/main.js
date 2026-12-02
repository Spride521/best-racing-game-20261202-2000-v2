// Dustline GP: top-down arcade racing, 4 laps × 5 cars. Fixed 1/60 s steps
// with a bounded accumulator (max 5 steps, overruns dropped) and 2 physics
// substeps per update. Keyboard + mouse, offline, no network requests.

import { mulberry32, clamp } from './rng.js';
import { TRACK_LENGTH, pointAt, PICKUPS } from './track.js';
import { Car, TOTAL_LAPS, collideCars } from './car.js';
import { aiInput, autopilotInput } from './ai.js';
import { Sound } from './audio.js';
import { Renderer, fmtTime } from './render.js';

const DT = 1 / 60;
const params = new URLSearchParams(location.search);
const SHOT = params.get('shot');
const SEED = Number(params.get('seed') || 1);
let AUTOPILOT = params.get('autopilot') === '1';
const HANDICAP = Number(params.get('handicap') || 1);

const canvas = document.getElementById('game');
const renderer = new Renderer(canvas);
const sound = new Sound();

// ---- cars ----
const ROSTER = [
  { name: 'YOU', color: '#e5322b', body: 'f1', maxSpeed: 380, accel: 325, lineOffset: 0, player: true },
  { name: 'AZURE', color: '#2b7de2', body: 'sedan', maxSpeed: 340, accel: 300, lineOffset: -42 },
  { name: 'FERN', color: '#37b24d', body: 'hatch', maxSpeed: 330, accel: 310, lineOffset: 46 },
  { name: 'EMBER', color: '#f08c1e', body: 'pickup', maxSpeed: 325, accel: 295, lineOffset: -18 },
  { name: 'VIOLET', color: '#8a5cf6', body: 'coupe', maxSpeed: 345, accel: 305, lineOffset: 30 },
];

const cars = ROSTER.map((r) => new Car({
  name: r.name, color: r.color, body: r.body,
  maxSpeed: r.maxSpeed, accel: r.accel,
  lineOffset: r.lineOffset, isPlayer: !!r.player,
  handicap: r.player ? HANDICAP : 1,
}));
const player = cars[0];

const G = {
  cars, player,
  state: 'title', // title | countdown | racing | paused | finished
  time: 0, // wall/visual clock, always advances
  raceTime: 0, // race clock, advances only while racing
  countdownT: 0,
  countdownLights: 0,
  lapStartTime: 0,
  lapTimes: [],
  lastLap: 0,
  bestLap: 0,
  position: 5,
  standings: [],
  playerWon: false,
  hudTime: 0,
  visualRng: mulberry32(SEED),
  rng: mulberry32(SEED ^ 0x9e3779b9),
  events: [],
  prevState: 'title',
};

const world = {
  cars, time: 0, events: G.events,
  rng: () => G.rng(),
};

function gridCars() {
  // Two per row, player alone at the back.
  const slots = [
    [cars[1], -35, -46], [cars[2], -35, 46],
    [cars[3], -95, -46], [cars[4], -95, 46],
    [cars[0], -158, 0],
  ];
  for (const [car, s, lat] of slots) {
    car.reset(s);
    const p = pointAt(s);
    car.placeAt(s, lat, p.angle);
  }
  for (const pk of PICKUPS) {
    pk.taken = false;
    pk.respawnAt = 0;
  }
  G.raceTime = 0;
  world.time = 0;
  G.lapStartTime = 0;
  G.lapTimes = [];
  G.lastLap = 0;
  G.bestLap = 0;
  G.position = 5;
  G.standings = [];
  G.playerWon = false;
  G.hudTime = 0;
  G.events.length = 0;
}

function startRace() {
  gridCars();
  G.state = 'countdown';
  G.countdownT = 0;
  G.countdownLights = 0;
  sound.countBeep(false);
}

function computePositions() {
  const order = [...cars].sort((a, b) => {
    if (a.finished && b.finished) return a.finishTime - b.finishTime;
    if (a.finished) return -1;
    if (b.finished) return 1;
    return b.progress - a.progress;
  });
  G.position = order.indexOf(player) + 1;
  G.standings = order.map((car) => ({
    name: car.name,
    isPlayer: car.isPlayer,
    timeText: car.finished
      ? fmtTime(car.finishTime)
      : `LAP ${car.displayLap}/${TOTAL_LAPS}`,
  }));
  G.playerWon = player.finished && G.position === 1;
}

// ---- input ----
const keys = new Set();
let nitroEdge = false;
let pausedFrom = null;

function playerInput() {
  const up = keys.has('ArrowUp') || keys.has('KeyW');
  const down = keys.has('ArrowDown') || keys.has('KeyS');
  const left = keys.has('ArrowLeft') || keys.has('KeyA');
  const right = keys.has('ArrowRight') || keys.has('KeyD');
  const drift = keys.has('ShiftLeft') || keys.has('ShiftRight');
  let nitro = false;
  if (nitroEdge) {
    nitro = true;
    nitroEdge = false;
  }
  return {
    throttle: up ? 1 : 0,
    brake: down,
    steer: (left ? -1 : 0) + (right ? 1 : 0),
    handbrake: drift,
    nitro,
  };
}

addEventListener('keydown', (e) => {
  sound.unlock();
  if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Space'].includes(e.code)) {
    e.preventDefault();
  }
  if (e.code === 'Space' && !e.repeat) nitroEdge = true;
  if (e.code === 'Enter' && !e.repeat) {
    if (G.state === 'title' || G.state === 'finished') startRace();
  }
  if ((e.code === 'KeyP' || e.code === 'Escape') && !e.repeat) {
    if (G.state === 'racing' || G.state === 'countdown') {
      pausedFrom = G.state;
      G.state = 'paused';
      sound.setPaused(true);
    } else if (G.state === 'paused') {
      G.state = pausedFrom || 'racing';
      sound.setPaused(false);
    }
  }
  keys.add(e.code);
});
addEventListener('keyup', (e) => keys.delete(e.code));
addEventListener('pointerdown', () => {
  sound.unlock();
  if (G.state === 'title' || G.state === 'finished') startRace();
});
addEventListener('blur', () => keys.clear());

// ---- simulation ----
function stepSim(dt) {
  // Two physics substeps per fixed update.
  for (let sub = 0; sub < 2; sub++) {
    const h = dt / 2;
    for (const car of cars) {
      let input;
      if (car.isPlayer && !AUTOPILOT) input = playerInput();
      else if (car.isPlayer) input = autopilotInput(car, world);
      else input = aiInput(car, world, player);
      if (input.nitro) car.tryNitro();
      car.substep(h, input, world);
    }
    collideCars(cars, world);
    world.time += h;
    G.raceTime = world.time;
  }
  // Pickups respawn on the race clock.
  for (const pk of PICKUPS) {
    if (pk.taken && world.time >= pk.respawnAt) pk.taken = false;
  }
  // Lap timing for the player.
  if (player.lap > G.lapTimes.length) {
    const t = G.raceTime - G.lapStartTime;
    G.lapTimes.push(t);
    G.lastLap = t;
    if (!G.bestLap || t < G.bestLap) G.bestLap = t;
    G.lapStartTime = G.raceTime;
  }
  computePositions();
  for (const car of cars) car.leaveMarks(world);
  // Events: sounds + shake.
  for (const ev of world.events) {
    if (ev.type === 'boost') {
      sound.boost();
      if (ev.car.isPlayer) renderer.shake = 5;
    } else if (ev.type === 'pickup') {
      if (ev.car.isPlayer) sound.pickup();
    } else if (ev.type === 'collide') {
      sound.collide(ev.speed);
      if (ev.car.isPlayer || ev.other.isPlayer) renderer.shake = Math.min(9, ev.speed * 0.03);
    }
  }
  world.events.length = 0;
  // HUD clock freezes at the player's finish time.
  G.hudTime = player.finished ? player.finishTime : G.raceTime;
  if (player.finished && G.state === 'racing') {
    G.state = 'finished';
    sound.finish();
  }
}

function update(dt) {
  if (G.state === 'countdown') {
    G.countdownT += dt;
    const lights = Math.min(3, Math.floor(G.countdownT / 0.65));
    if (lights > G.countdownLights) {
      G.countdownLights = lights;
      sound.countBeep(lights >= 3);
    }
    if (G.countdownT >= 1.95) {
      G.state = 'racing';
    }
    return;
  }
  if (G.state !== 'racing') return;
  stepSim(dt);
}

// ---- main loop: fixed-step accumulator, max 5 steps, overruns dropped ----
let last = performance.now();
let acc = 0;
function frame(now) {
  const elapsed = Math.min(0.25, (now - last) / 1000);
  last = now;
  G.time += elapsed;
  acc += elapsed;
  let steps = 0;
  while (acc >= DT && steps < 5) {
    update(DT);
    acc -= DT;
    steps += 1;
  }
  if (steps === 5) acc = 0; // drop the backlog rather than spiral
  renderer.updateCamera(player, G.visualRng);
  sound.update(
    clamp(Math.abs(player.vf) / player.maxSpeed, 0, 1),
    keys.has('ArrowUp') || keys.has('KeyW') ? 1 : 0,
    player.drifting,
    G.state === 'racing',
  );
  renderer.draw(G);
  requestAnimationFrame(frame);
}

// ---- deterministic ?shot= scenes ----
function runShot(shot) {
  gridCars();
  // Racing shots drive the player with the autopilot; otherwise the player
  // would sit at the grid with no keys pressed and the shot would show an
  // empty track.
  if (shot === 'race' || shot === 'boost' || shot === 'finish') AUTOPILOT = true;
  if (shot === 'title') {
    G.state = 'title';
    G.time = 0.5;
  } else if (shot === 'race') {
    G.state = 'racing';
    for (let i = 0; i < 42 * 60; i++) stepSim(DT);
    G.time = 42;
  } else if (shot === 'boost') {
    G.state = 'racing';
    for (let i = 0; i < 20 * 60; i++) stepSim(DT);
    // Freeze the player on pad 1 mid-boost, at speed.
    const pad = { s: 0.47 * TRACK_LENGTH, lat: -30 };
    const p = pointAt(pad.s);
    player.x = p.x + p.nx * pad.lat;
    player.y = p.y + p.ny * pad.lat;
    player.angle = p.angle;
    player.vx = Math.cos(p.angle) * 520;
    player.vy = Math.sin(p.angle) * 520;
    player.vf = 520;
    player.boostTimer = 1.0;
    player.nitroTimer = 0;
    G.time = 20;
  } else if (shot === 'finish') {
    G.state = 'racing';
    let guard = 0;
    while (!player.finished && guard < 130 * 60) {
      stepSim(DT);
      guard += 1;
    }
    G.state = 'finished';
    computePositions();
    G.time = player.finishTime || 70;
  } else {
    G.state = 'title';
    G.time = 0.5;
  }
  // Snap the camera onto the player: the smooth follow (0.12/step) would
  // still be near the grid after a teleport.
  renderer.snapTo(player);
  renderer.draw(G);
  document.title = `shot:${shot}`;
  window.__shotReady = true;
}

// ---- debug / verification hooks (read-only state + teleport) ----
window.__gameState = function () {
  return {
    state: G.state,
    lap: player.displayLap,
    lapsDone: player.lap,
    position: G.position,
    raceTime: G.raceTime,
    hudTime: G.hudTime,
    speed: player.vf,
    absSpeed: Math.abs(player.vf),
    finished: player.finished,
    finishTime: player.finishTime,
    nitro: player.nitro,
    nextGate: player.nextGate,
    started: player.started,
    trackLength: TRACK_LENGTH,
    gate: TRACK_LENGTH / 8,
    countdownLights: G.countdownLights,
    cars: cars.map((c) => ({
      name: c.name, lap: c.lap, progress: Math.round(c.progress),
      finished: c.finished, finishTime: c.finishTime,
      x: Math.round(c.x), y: Math.round(c.y),
    })),
  };
};
window.__debug = {
  teleport(s, lat) {
    const p = pointAt(s);
    player.x = p.x + p.nx * lat;
    player.y = p.y + p.ny * lat;
    player.angle = p.angle;
    player.vx = 0;
    player.vy = 0;
    player.vf = 0;
    player.vl = 0;
    player.u = s;
    player.prevS = ((s % TRACK_LENGTH) + TRACK_LENGTH) % TRACK_LENGTH;
    player.hint = p.index;
    player.near = null;
  },
  state() {
    return G.state;
  },
};

// ---- boot ----
gridCars();
computePositions();
if (SHOT) {
  runShot(SHOT);
} else {
  if (AUTOPILOT) startRace();
  requestAnimationFrame(frame);
}
