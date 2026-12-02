// Dustline GP renderer: canvas 2D, camera follows the player. Grass with
// seeded speckles, kerbed asphalt, checkered start line, chevron boost pads,
// five distinct car silhouettes, skid marks, smoke, boost flames, HUD with
// lap / position / speed / times / minimap, countdown lights, title and
// results screens.

import { clamp, hash2 } from './rng.js';
import {
  TRACK_POINTS, TRACK_LENGTH, TRACK_HALF_WIDTH, BOOST_PADS, PICKUPS,
  WORLD, pointAt, gateS,
} from './track.js';
import { TOTAL_LAPS } from './car.js';

const W = 1280;
const H = 800;

export class Renderer {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.camX = 0;
    this.camY = 0;
    this.shake = 0;
  }

  // Camera follows the player, clamped to the world; shake decays. The
  // smoothing and the shake decay scale with the elapsed frame time, so
  // the camera feels the same at 30, 60 and 120 Hz.
  updateCamera(player, rng, dt) {
    const tx = clamp(player.x - W / 2, WORLD.x0 - 140, WORLD.x1 - W + 140);
    const ty = clamp(player.y - H / 2, WORLD.y0 - 140, WORLD.y1 - H + 140);
    const k = 1 - Math.exp(-(dt || 1 / 60) * 7);
    this.camX += (tx - this.camX) * k;
    this.camY += (ty - this.camY) * k;
    this.shake *= Math.exp(-(dt || 1 / 60) * 9);
    if (this.shake < 0.2) this.shake = 0;
    this.shakeX = (rng() * 2 - 1) * this.shake;
    this.shakeY = (rng() * 2 - 1) * this.shake;
  }

  // Hard snap onto the player (screenshot mode after a teleport).
  snapTo(player) {
    this.camX = clamp(player.x - W / 2, WORLD.x0 - 140, WORLD.x1 - W + 140);
    this.camY = clamp(player.y - H / 2, WORLD.y0 - 140, WORLD.y1 - H + 140);
    this.shake = 0;
    this.shakeX = 0;
    this.shakeY = 0;
  }

  view() {
    return {
      x0: this.camX + (this.shakeX || 0),
      y0: this.camY + (this.shakeY || 0),
      x1: this.camX + W + (this.shakeX || 0),
      y1: this.camY + H + (this.shakeY || 0),
    };
  }

  draw(G) {
    const ctx = this.ctx;
    const v = this.view();
    ctx.save();
    ctx.translate(-v.x0, -v.y0);
    this.drawGrass(v);
    this.drawTrack(v);
    this.drawPads(G, v);
    this.drawPickups(G, v);
    this.drawSkids(G, v);
    // Cars far-to-near so overlapping reads correctly.
    const cars = [...G.cars].sort((a, b) => (a.y - b.y));
    for (const car of cars) this.drawCar(car, G);
    this.drawSmoke(G);
    ctx.restore();
    if (G.state !== 'title') this.drawHUD(G);
    if (G.state === 'title') this.drawTitle(G);
    if (G.state === 'countdown') this.drawCountdown(G);
    if (G.state === 'racing' && G.goTimer > 0) this.drawGo(G);
    if (G.state === 'paused') this.drawPaused();
    if (G.state === 'finished') this.drawResults(G);
  }

  drawGrass(v) {
    const ctx = this.ctx;
    ctx.fillStyle = '#3f8f3a';
    ctx.fillRect(v.x0 - 20, v.y0 - 20, W + 40, H + 40);
    // Seeded speckles: deterministic per 90 px cell.
    const cell = 90;
    const x0 = Math.floor(v.x0 / cell);
    const x1 = Math.floor(v.x1 / cell);
    const y0 = Math.floor(v.y0 / cell);
    const y1 = Math.floor(v.y1 / cell);
    for (let cx = x0; cx <= x1; cx++) {
      for (let cy = y0; cy <= y1; cy++) {
        const h = hash2(cx, cy, 7);
        if (h < 0.45) continue;
        const px = cx * cell + hash2(cx, cy, 11) * cell;
        const py = cy * cell + hash2(cx, cy, 13) * cell;
        ctx.fillStyle = h > 0.75 ? '#357f31' : '#4a9a44';
        ctx.beginPath();
        ctx.arc(px, py, 3 + h * 5, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }

  // Asphalt band + red/white kerbs on both edges + start line.
  drawTrack(v) {
    const ctx = this.ctx;
    const pts = TRACK_POINTS;
    // Asphalt.
    ctx.beginPath();
    ctx.moveTo(pts[0].x, pts[0].y);
    for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y);
    ctx.closePath();
    ctx.strokeStyle = '#3a3d42';
    ctx.lineWidth = TRACK_HALF_WIDTH * 2;
    ctx.lineJoin = 'round';
    ctx.stroke();
    // Centre dashes.
    ctx.beginPath();
    ctx.moveTo(pts[0].x, pts[0].y);
    for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y);
    ctx.closePath();
    ctx.strokeStyle = '#c8cdd4';
    ctx.lineWidth = 4;
    ctx.setLineDash([34, 46]);
    ctx.stroke();
    ctx.setLineDash([]);
    // Kerbs: offset polylines, alternating red/white blocks.
    for (const side of [-1, 1]) {
      for (let i = 0; i < pts.length; i += 2) {
        const a = pts[i];
        const b = pts[(i + 2) % pts.length];
        const ax = a.x + a.nx * side * (TRACK_HALF_WIDTH + 7);
        const ay = a.y + a.ny * side * (TRACK_HALF_WIDTH + 7);
        const bx = b.x + b.nx * side * (TRACK_HALF_WIDTH + 7);
        const by = b.y + b.ny * side * (TRACK_HALF_WIDTH + 7);
        ctx.strokeStyle = (Math.floor(i / 2) % 2 === 0) ? '#d23b2e' : '#f2f2f2';
        ctx.lineWidth = 14;
        ctx.beginPath();
        ctx.moveTo(ax, ay);
        ctx.lineTo(bx, by);
        ctx.stroke();
      }
    }
    // Start/finish checker band at s = 0.
    const p0 = pointAt(0);
    const half = TRACK_HALF_WIDTH;
    const sq = 12;
    for (let r = -2; r < 2; r++) {
      for (let c = 0; c < Math.floor((half * 2) / sq); c++) {
        const along = r * sq;
        const lat = -half + c * sq;
        const x = p0.x + Math.cos(p0.angle) * along + p0.nx * lat;
        const y = p0.y + Math.sin(p0.angle) * along + p0.ny * lat;
        ctx.fillStyle = (r + c) % 2 === 0 ? '#111' : '#f8f8f8';
        ctx.save();
        ctx.translate(x, y);
        ctx.rotate(p0.angle);
        ctx.fillRect(-sq / 2, -sq / 2, sq, sq);
        ctx.restore();
      }
    }
  }

  drawPads(G, v) {
    const ctx = this.ctx;
    for (const pad of BOOST_PADS) {
      const p = pointAt(pad.s);
      const cx = p.x + p.nx * pad.lat;
      const cy = p.y + p.ny * pad.lat;
      if (cx < v.x0 - 120 || cx > v.x1 + 120 || cy < v.y0 - 120 || cy > v.y1 + 120) continue;
      ctx.save();
      ctx.translate(cx, cy);
      ctx.rotate(p.angle);
      ctx.fillStyle = 'rgba(32, 220, 235, 0.28)';
      ctx.fillRect(-60, -58, 120, 116);
      // Chevrons pointing along the track.
      ctx.fillStyle = '#20dceb';
      for (let i = -1; i <= 1; i++) {
        const x = i * 36;
        ctx.beginPath();
        ctx.moveTo(x - 16, -34);
        ctx.lineTo(x + 10, 0);
        ctx.lineTo(x - 16, 34);
        ctx.lineTo(x - 2, 0);
        ctx.closePath();
        ctx.fill();
      }
      ctx.restore();
    }
  }

  drawPickups(G, v) {
    const ctx = this.ctx;
    for (const pk of PICKUPS) {
      if (pk.taken) continue;
      const p = pointAt(pk.s);
      const bob = Math.sin(G.time * 3 + pk.id * 1.7) * 4;
      const cx = p.x + p.nx * pk.lat;
      const cy = p.y + p.ny * pk.lat + bob;
      if (cx < v.x0 - 60 || cx > v.x1 + 60 || cy < v.y0 - 60 || cy > v.y1 + 60) continue;
      ctx.save();
      ctx.translate(cx, cy);
      ctx.fillStyle = '#f7c948';
      ctx.strokeStyle = '#8a6d00';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(0, 0, 15, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = '#3a2f00';
      ctx.font = 'bold 17px sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('N', 0, 1);
      ctx.restore();
    }
  }

  drawSkids(G, v) {
    const ctx = this.ctx;
    ctx.strokeStyle = 'rgba(20,20,20,0.5)';
    ctx.lineWidth = 5;
    ctx.lineCap = 'round';
    for (const car of G.cars) {
      for (const m of car.skids) {
        if (m.x < v.x0 - 30 || m.x > v.x1 + 30 || m.y < v.y0 - 30 || m.y > v.y1 + 30) continue;
        ctx.globalAlpha = clamp(m.life, 0, 0.55);
        ctx.beginPath();
        ctx.moveTo(m.x - Math.cos(m.a) * 7, m.y - Math.sin(m.a) * 7);
        ctx.lineTo(m.x + Math.cos(m.a) * 7, m.y + Math.sin(m.a) * 7);
        ctx.stroke();
      }
    }
    ctx.globalAlpha = 1;
  }

  drawSmoke(G) {
    const ctx = this.ctx;
    for (const car of G.cars) {
      for (const s of car.smoke) {
        ctx.globalAlpha = clamp(s.life * 0.4, 0, 0.4);
        ctx.fillStyle = '#ddd';
        ctx.beginPath();
        ctx.arc(s.x, s.y, s.r * (2 - s.life), 0, Math.PI * 2);
        ctx.fill();
      }
    }
    ctx.globalAlpha = 1;
  }

  drawCar(car, G) {
    const ctx = this.ctx;
    ctx.save();
    ctx.translate(car.x, car.y);
    ctx.rotate(car.angle);
    // Boost / nitro flame, length from the seeded visual RNG.
    if (car.boostTimer > 0 || car.nitroTimer > 0) {
      const len = 26 + G.visualRng() * 22;
      const grad = ctx.createLinearGradient(-20, 0, -20 - len, 0);
      grad.addColorStop(0, 'rgba(255,190,60,0.95)');
      grad.addColorStop(1, 'rgba(255,80,20,0)');
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.moveTo(-20, -7);
      ctx.lineTo(-20 - len, 0);
      ctx.lineTo(-20, 7);
      ctx.closePath();
      ctx.fill();
    }
    this.drawBody(car);
    ctx.restore();
    // Player marker.
    if (car.isPlayer) {
      ctx.save();
      ctx.translate(car.x, car.y - 34);
      ctx.fillStyle = '#fff';
      ctx.beginPath();
      ctx.moveTo(0, 8);
      ctx.lineTo(-7, -4);
      ctx.lineTo(7, -4);
      ctx.closePath();
      ctx.fill();
      ctx.restore();
    }
  }

  drawBody(car) {
    const ctx = this.ctx;
    const c = car.color;
    ctx.fillStyle = '#151515';
    // Wheels.
    for (const [wx, wy] of [[13, -13], [13, 13], [-13, -13], [-13, 13]]) {
      ctx.save();
      ctx.translate(wx, wy);
      ctx.rotate(car.steerVis * 0.3 * (wx > 0 ? 1 : 0));
      ctx.fillRect(-6, -3.5, 12, 7);
      ctx.restore();
    }
    ctx.fillStyle = c;
    if (car.body === 'f1') {
      // Formula car: nose, wings, cockpit, engine cover.
      ctx.beginPath();
      ctx.moveTo(24, 0);
      ctx.lineTo(14, -7);
      ctx.lineTo(-14, -8);
      ctx.lineTo(-20, -4);
      ctx.lineTo(-20, 4);
      ctx.lineTo(-14, 8);
      ctx.lineTo(14, 7);
      ctx.closePath();
      ctx.fill();
      ctx.fillStyle = '#f5f5f5';
      ctx.fillRect(-20, -11, 5, 22); // rear wing
      ctx.fillRect(20, -8, 4, 16); // front wing
      ctx.fillStyle = '#20242a';
      ctx.beginPath();
      ctx.ellipse(-2, 0, 7, 5, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = '#ffd23e';
      ctx.fillRect(-14, -2, 10, 4);
    } else if (car.body === 'pickup') {
      ctx.beginPath();
      ctx.roundRect(-23, -11, 46, 22, 4);
      ctx.fill();
      ctx.fillStyle = '#20242a';
      ctx.beginPath();
      ctx.roundRect(2, -8, 12, 16, 3);
      ctx.fill();
      ctx.fillStyle = 'rgba(255,255,255,0.25)';
      ctx.fillRect(-20, -8, 16, 16); // bed
      ctx.fillStyle = '#20242a';
      ctx.fillRect(14, -8, 3, 16);
    } else {
      // Sedan / hatch / coupe: rounded body + roof + glass.
      const len = car.body === 'hatch' ? 40 : 46;
      const wdt = car.body === 'coupe' ? 20 : 22;
      ctx.beginPath();
      ctx.roundRect(-len / 2, -wdt / 2, len, wdt, 7);
      ctx.fill();
      ctx.fillStyle = '#20242a';
      ctx.beginPath();
      ctx.roundRect(-6, -wdt / 2 + 3, 15, wdt - 6, 4);
      ctx.fill();
      ctx.fillStyle = 'rgba(255,255,255,0.35)';
      ctx.fillRect(-len / 2 + 4, -2, 6, 4);
      ctx.fillStyle = '#ffd23e';
      ctx.fillRect(len / 2 - 3, -wdt / 2 + 2, 2, 4);
      ctx.fillRect(len / 2 - 3, wdt / 2 - 6, 2, 4);
    }
  }

  // ---- HUD ----
  drawHUD(G) {
    const ctx = this.ctx;
    const p = G.player;
    ctx.save();
    // Top-left: lap + position.
    ctx.fillStyle = 'rgba(10,12,16,0.72)';
    ctx.beginPath();
    ctx.roundRect(14, 14, 250, 64, 10);
    ctx.fill();
    ctx.fillStyle = '#fff';
    ctx.font = 'bold 26px sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(`LAP ${p.displayLap}/${TOTAL_LAPS}`, 28, 34);
    ctx.font = 'bold 30px sans-serif';
    ctx.fillStyle = '#ffd23e';
    ctx.fillText(`${G.position}${this.ordinal(G.position)}`, 28, 62);
    ctx.fillStyle = '#fff';
    ctx.font = '16px sans-serif';
    ctx.fillText(`/ ${G.cars.length}`, 78, 62);
    // Top-center: timer / last / best.
    ctx.fillStyle = 'rgba(10,12,16,0.72)';
    ctx.beginPath();
    ctx.roundRect(W / 2 - 150, 14, 300, 64, 10);
    ctx.fill();
    ctx.textAlign = 'center';
    ctx.fillStyle = '#fff';
    ctx.font = 'bold 24px monospace';
    ctx.fillText(fmtTime(G.hudTime), W / 2, 34);
    ctx.font = '15px monospace';
    ctx.fillStyle = '#c8cdd4';
    ctx.fillText(`LAST ${G.lastLap ? fmtTime(G.lastLap) : '--:--.---'}   BEST ${G.bestLap ? fmtTime(G.bestLap) : '--:--.---'}`, W / 2, 60);
    // Top-right: speed + nitro.
    ctx.fillStyle = 'rgba(10,12,16,0.72)';
    ctx.beginPath();
    ctx.roundRect(W - 214, 14, 200, 64, 10);
    ctx.fill();
    ctx.textAlign = 'right';
    ctx.fillStyle = '#fff';
    ctx.font = 'bold 30px monospace';
    ctx.fillText(`${Math.round(Math.abs(p.vf) * 0.36)}`, W - 66, 38);
    ctx.font = '15px sans-serif';
    ctx.fillStyle = '#c8cdd4';
    ctx.fillText('km/h', W - 28, 38);
    ctx.textAlign = 'left';
    ctx.font = 'bold 15px sans-serif';
    ctx.fillStyle = p.nitro > 0 ? '#f7c948' : '#666';
    ctx.fillText('NITRO', W - 200, 62);
    // Nitro pips as drawn rectangles (unicode block glyphs render as tofu
    // in the headless font set; hollow outlines read the same way, so empty
    // pips are filled dark instead).
    for (let i = 0; i < 3; i++) {
      const px = W - 140 + i * 20;
      ctx.fillStyle = i < p.nitro ? '#f7c948' : '#3a3f46';
      ctx.fillRect(px, 50, 14, 14);
    }
    if (p.boostTimer > 0 || p.nitroTimer > 0) {
      ctx.fillStyle = '#20dceb';
      ctx.font = 'bold 18px sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('BOOST!', W / 2, 96);
      ctx.textAlign = 'left';
    }
    this.drawMinimap(G);
    ctx.restore();
  }

  ordinal(n) {
    return n === 1 ? 'st' : n === 2 ? 'nd' : n === 3 ? 'rd' : 'th';
  }

  drawMinimap(G) {
    const ctx = this.ctx;
    const mw = 190;
    const mh = 118;
    const mx = W - mw - 16;
    const my = H - mh - 16;
    const sx = mw / (WORLD.x1 - WORLD.x0);
    const sy = mh / (WORLD.y1 - WORLD.y0);
    ctx.fillStyle = 'rgba(10,12,16,0.72)';
    ctx.beginPath();
    ctx.roundRect(mx - 6, my - 6, mw + 12, mh + 12, 8);
    ctx.fill();
    ctx.beginPath();
    ctx.moveTo(mx + (TRACK_POINTS[0].x - WORLD.x0) * sx, my + (TRACK_POINTS[0].y - WORLD.y0) * sy);
    for (let i = 1; i < TRACK_POINTS.length; i++) {
      ctx.lineTo(mx + (TRACK_POINTS[i].x - WORLD.x0) * sx, my + (TRACK_POINTS[i].y - WORLD.y0) * sy);
    }
    ctx.closePath();
    ctx.strokeStyle = '#888';
    ctx.lineWidth = 5;
    ctx.stroke();
    ctx.strokeStyle = '#e8e8e8';
    ctx.lineWidth = 2;
    ctx.stroke();
    for (const car of G.cars) {
      ctx.fillStyle = car.isPlayer ? '#ff3b30' : car.color;
      ctx.beginPath();
      ctx.arc(mx + (car.x - WORLD.x0) * sx, my + (car.y - WORLD.y0) * sy, car.isPlayer ? 5 : 3.5, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  drawTitle(G) {
    const ctx = this.ctx;
    ctx.fillStyle = 'rgba(8,10,14,0.55)';
    ctx.fillRect(0, 0, W, H);
    ctx.textAlign = 'center';
    ctx.fillStyle = '#ffd23e';
    ctx.font = 'bold 84px sans-serif';
    ctx.fillText('DUSTLINE GP', W / 2, 250);
    ctx.fillStyle = '#fff';
    ctx.font = '28px sans-serif';
    ctx.fillText('4 laps · 5 cars · top-down arcade racing', W / 2, 305);
    ctx.font = '20px sans-serif';
    ctx.fillStyle = '#c8cdd4';
    ctx.fillText('Arrows / WASD to drive · Space for nitro · Shift to drift · P to pause', W / 2, 350);
    ctx.fillStyle = '#20dceb';
    ctx.font = 'bold 26px sans-serif';
    const blink = Math.floor(G.time * 2) % 2 === 0;
    if (blink) ctx.fillText('Press ENTER to race', W / 2, 430);
    ctx.fillStyle = '#fff';
    ctx.font = '16px sans-serif';
    ctx.fillText('Cyan pads boost you · yellow cans are nitro · mind the hairpin', W / 2, 480);
  }

  drawCountdown(G) {
    const ctx = this.ctx;
    const lights = G.countdownLights; // 0..3
    ctx.textAlign = 'center';
    for (let i = 0; i < 3; i++) {
      const x = W / 2 + (i - 1) * 90;
      const y = 210;
      ctx.beginPath();
      ctx.arc(x, y, 30, 0, Math.PI * 2);
      ctx.fillStyle = i < lights ? '#ff2e2e' : '#3a1515';
      ctx.fill();
      ctx.strokeStyle = '#111';
      ctx.lineWidth = 4;
      ctx.stroke();
    }
  }

  // GO is drawn for 0.9 s after controls go live, in the racing state —
  // never inside the countdown, where it could vanish before a frame.
  drawGo(G) {
    const ctx = this.ctx;
    ctx.textAlign = 'center';
    ctx.fillStyle = '#37e05a';
    ctx.font = 'bold 64px sans-serif';
    ctx.fillText('GO!', W / 2, 330);
  }

  drawPaused() {
    const ctx = this.ctx;
    ctx.fillStyle = 'rgba(8,10,14,0.6)';
    ctx.fillRect(0, 0, W, H);
    ctx.fillStyle = '#fff';
    ctx.font = 'bold 56px sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('PAUSED', W / 2, H / 2 - 10);
    ctx.font = '20px sans-serif';
    ctx.fillStyle = '#c8cdd4';
    ctx.fillText('Press P to resume', W / 2, H / 2 + 34);
  }

  drawResults(G) {
    const ctx = this.ctx;
    ctx.fillStyle = 'rgba(8,10,14,0.72)';
    ctx.fillRect(0, 0, W, H);
    ctx.textAlign = 'center';
    ctx.fillStyle = '#ffd23e';
    ctx.font = 'bold 56px sans-serif';
    ctx.fillText(G.playerWon ? 'YOU WIN!' : `P${G.position} — RACE OVER`, W / 2, 150);
    ctx.font = '22px sans-serif';
    ctx.fillStyle = '#fff';
    ctx.fillText(`Your time: ${fmtTime(G.player.finishTime)}`, W / 2, 200);
    // Standings table.
    const rows = G.standings;
    const y0 = 250;
    ctx.font = '20px monospace';
    rows.forEach((row, i) => {
      const y = y0 + i * 36;
      ctx.fillStyle = row.isPlayer ? '#ffd23e' : '#fff';
      ctx.textAlign = 'left';
      ctx.fillText(`${i + 1}`, W / 2 - 220, y);
      ctx.fillText(row.name, W / 2 - 180, y);
      ctx.textAlign = 'right';
      ctx.fillText(row.timeText, W / 2 + 220, y);
    });
    ctx.textAlign = 'center';
    ctx.fillStyle = '#c8cdd4';
    ctx.font = '18px sans-serif';
    ctx.fillText(`Best lap: ${G.bestLap ? fmtTime(G.bestLap) : '--:--.---'}`, W / 2, y0 + rows.length * 36 + 24);
    const blink = Math.floor(G.time * 2) % 2 === 0;
    if (blink) {
      ctx.fillStyle = '#20dceb';
      ctx.font = 'bold 24px sans-serif';
      ctx.fillText('Press ENTER for the next race', W / 2, y0 + rows.length * 36 + 66);
    }
  }
}

export function fmtTime(t) {
  if (!Number.isFinite(t) || t <= 0) return '0:00.000';
  const m = Math.floor(t / 60);
  const s = Math.floor(t % 60);
  const ms = Math.floor((t * 1000) % 1000);
  return `${m}:${String(s).padStart(2, '0')}.${String(ms).padStart(3, '0')}`;
}
