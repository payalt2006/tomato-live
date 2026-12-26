/** Chip sounds and a small original tune, off until someone turns them on. */
let ac, master, timer, step = 0;
export let on = false;
const hz = (n) => 440 * 2 ** ((n - 69) / 12);
function tone(f, at, len, type = 'square', vol = 0.12, to) {
  const o = ac.createOscillator(), g = ac.createGain();
  o.type = type;
  o.frequency.setValueAtTime(f, at);
  if (to) o.frequency.exponentialRampToValueAtTime(to, at + len);
  g.gain.setValueAtTime(vol, at);
  g.gain.exponentialRampToValueAtTime(0.0008, at + len);
  o.connect(g).connect(master);
  o.start(at); o.stop(at + len);
}
const FX = {
  jump: (t) => tone(260, t, 0.16, 'square', 0.1, 620),
  coin: (t) => { tone(1175, t, 0.06, 'square', 0.08); tone(1568, t + 0.06, 0.18, 'square', 0.08); },
  stomp: (t) => tone(320, t, 0.14, 'square', 0.14, 70),
  hurt: (t) => tone(220, t, 0.3, 'sawtooth', 0.14, 55),
  boing: (t) => tone(180, t, 0.3, 'triangle', 0.25, 900),
  power: (t) => [60, 64, 67, 72, 76].forEach((n, i) => tone(hz(n + 12), t + i * 0.055, 0.1)),
  bell: (t) => { tone(1760, t, 0.5, 'triangle', 0.2); tone(1397, t + 0.22, 0.6, 'triangle', 0.2); },
  zap: (t) => tone(900, t, 0.2, 'sawtooth', 0.09, 160),
  block: (t) => { tone(140, t, 0.12, 'square', 0.16); tone(1046, t + 0.05, 0.25, 'triangle', 0.16); },
  boom: (t) => { tone(160, t, 0.5, 'sawtooth', 0.18, 30); tone(90, t, 0.4, 'square', 0.12, 25); },
  talk: (t) => tone(420 + Math.random() * 160, t, 0.03, 'square', 0.035),
  win: (t) => [67, 71, 74, 79, 78, 79, 83].forEach((n, i) => tone(hz(n), t + i * 0.11, 0.2, 'square', 0.1)),
};
export const play = (name) => { if (on) FX[name]?.(ac.currentTime); };
const LEAD = [69, 0, 72, 74, 0, 76, 74, 0, 72, 0, 69, 67, 0, 69, 0, 0, 67, 0, 69, 72, 0, 74, 72, 0, 69, 0, 67, 64, 0, 67, 0, 0];
const BASS = [45, 45, 52, 45, 43, 43, 50, 43];
function loop() {
  const t = ac.currentTime + 0.03, i = step++ % 32;
  if (LEAD[i]) tone(hz(LEAD[i]), t, 0.13, 'square', 0.035);
  if (i % 2 === 0) tone(hz(BASS[(i / 2 | 0) % 8]), t, 0.17, 'triangle', 0.13);
  if (i % 4 === 2) tone(6000, t, 0.02, 'square', 0.012);
}
export function toggle() {
  on = !on;
  if (on) {
    ac ??= new AudioContext();
    if (!master) { master = ac.createGain(); master.gain.value = 0.8; master.connect(ac.destination); }
    ac.resume();
    timer = setInterval(loop, 135);
    play('coin');
  } else clearInterval(timer);
  return on;
}
document.addEventListener('visibilitychange', () => { if (!ac || !on) return; clearInterval(timer); if (!document.hidden) timer = setInterval(loop, 135); });
