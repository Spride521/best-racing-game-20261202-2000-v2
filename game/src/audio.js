// Dustline GP sound: everything is synthesised with WebAudio — engine,
// skid, boost, collision thump and the finish arpeggio. No audio files.
// The context is created on the first user gesture; pause fades the engine
// and skid out and restores them on resume.

export class Sound {
  constructor() {
    this.ctx = null;
    this.master = null;
    this.engineOsc = null;
    this.engineOsc2 = null;
    this.engineGain = null;
    this.skidGain = null;
    this.skidSrc = null;
    this.paused = false;
    this.savedEngine = 0;
    this.savedSkid = 0;
  }

  // Call from a user gesture (keydown / pointerdown).
  unlock() {
    if (this.ctx) {
      if (this.ctx.state === 'suspended') this.ctx.resume();
      return;
    }
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      this.ctx = new Ctx();
      this.master = this.ctx.createGain();
      this.master.gain.value = 0.5;
      this.master.connect(this.ctx.destination);

      // Engine: two detuned saws through a lowpass.
      const filt = this.ctx.createBiquadFilter();
      filt.type = 'lowpass';
      filt.frequency.value = 900;
      this.engineGain = this.ctx.createGain();
      this.engineGain.gain.value = 0;
      this.engineOsc = this.ctx.createOscillator();
      this.engineOsc.type = 'sawtooth';
      this.engineOsc.frequency.value = 70;
      this.engineOsc2 = this.ctx.createOscillator();
      this.engineOsc2.type = 'square';
      this.engineOsc2.frequency.value = 105;
      const g2 = this.ctx.createGain();
      g2.gain.value = 0.4;
      this.engineOsc.connect(filt);
      this.engineOsc2.connect(g2);
      g2.connect(filt);
      filt.connect(this.engineGain);
      this.engineGain.connect(this.master);
      this.engineOsc.start();
      this.engineOsc2.start();

      // Skid: looped noise through a bandpass.
      const len = this.ctx.sampleRate;
      const buf = this.ctx.createBuffer(1, len, this.ctx.sampleRate);
      const data = buf.getChannelData(0);
      for (let i = 0; i < len; i++) data[i] = Math.random() * 2 - 1;
      this.skidSrc = this.ctx.createBufferSource();
      this.skidSrc.buffer = buf;
      this.skidSrc.loop = true;
      const bp = this.ctx.createBiquadFilter();
      bp.type = 'bandpass';
      bp.frequency.value = 750;
      bp.Q.value = 1.2;
      this.skidGain = this.ctx.createGain();
      this.skidGain.gain.value = 0;
      this.skidSrc.connect(bp);
      bp.connect(this.skidGain);
      this.skidGain.connect(this.master);
      this.skidSrc.start();
    } catch (e) {
      this.ctx = null;
    }
  }

  // Per-frame engine/skid update from the player car.
  update(speedRatio, throttle, drifting, racing) {
    if (!this.ctx) return;
    const t = this.ctx.currentTime;
    const eng = racing && !this.paused ? 0.05 + throttle * 0.075 + speedRatio * 0.05 : 0;
    this.engineGain.gain.setTargetAtTime(eng, t, 0.08);
    const freq = 62 + speedRatio * 175 + throttle * 22;
    this.engineOsc.frequency.setTargetAtTime(freq, t, 0.06);
    this.engineOsc2.frequency.setTargetAtTime(freq * 1.494, t, 0.06);
    const skid = drifting && racing && !this.paused ? 0.11 : 0;
    this.skidGain.gain.setTargetAtTime(skid, t, 0.05);
  }

  setPaused(paused) {
    if (this.paused === paused) return;
    this.paused = paused;
    if (!this.ctx) return;
    const t = this.ctx.currentTime;
    if (paused) {
      this.savedEngine = this.engineGain.gain.value;
      this.savedSkid = this.skidGain.gain.value;
      this.engineGain.gain.setTargetAtTime(0, t, 0.1);
      this.skidGain.gain.setTargetAtTime(0, t, 0.1);
    } else {
      this.engineGain.gain.setTargetAtTime(this.savedEngine, t, 0.15);
      this.skidGain.gain.setTargetAtTime(this.savedSkid, t, 0.15);
    }
  }

  blip(freq, dur, type, vol, when = 0) {
    if (!this.ctx) return;
    const t = this.ctx.currentTime + when;
    const o = this.ctx.createOscillator();
    o.type = type;
    o.frequency.value = freq;
    const g = this.ctx.createGain();
    g.gain.setValueAtTime(vol, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + dur);
    o.connect(g);
    g.connect(this.master);
    o.start(t);
    o.stop(t + dur + 0.02);
  }

  boost() {
    if (!this.ctx) return;
    const t = this.ctx.currentTime;
    const o = this.ctx.createOscillator();
    o.type = 'sawtooth';
    o.frequency.setValueAtTime(220, t);
    o.frequency.exponentialRampToValueAtTime(880, t + 0.55);
    const g = this.ctx.createGain();
    g.gain.setValueAtTime(0.14, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + 0.6);
    o.connect(g);
    g.connect(this.master);
    o.start(t);
    o.stop(t + 0.65);
  }

  collide(strength) {
    this.blip(82, 0.16, 'sine', Math.min(0.3, 0.08 + strength * 0.001));
  }

  pickup() {
    this.blip(660, 0.09, 'sine', 0.12);
    this.blip(990, 0.12, 'sine', 0.12, 0.07);
  }

  countBeep(final) {
    this.blip(final ? 880 : 440, final ? 0.35 : 0.14, 'square', 0.1);
  }

  finish() {
    const notes = [523, 659, 784, 1047];
    notes.forEach((f, i) => this.blip(f, 0.22, 'triangle', 0.16, i * 0.11));
  }
}
