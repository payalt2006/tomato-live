import * as S from './sprites.js';
import { play } from './sound.js';
const { INK, px, disc, text, textWidth } = S;

export const calm = matchMedia('(prefers-reduced-motion: reduce)').matches;
const LEN = 2620; // kitchen door to front door
let GROUND = 40; // height of the road strip
const rnd = (seed) => () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646;
const mix = (a, b, t) => a.map((v, i) => Math.round(v + (b[i] - v) * t));
const rgb = (c) => `rgb(${c})`;
const pick = (r, a) => a[Math.floor(r() * a.length)];

const ART = {
  veg: Object.fromEntries(['tomato', 'lemon', 'brinjal', 'carrot', 'onion'].map((n) => [n, { ride: [0, 1].map((f) => S.riderSprite(n, f)), ouch: S.riderSprite(n, 0, 'ouch'), head: S.headSprite(n), no: S.headSprite(n, 'no') }])),
  chef: [S.chef(0), S.chef(1)], dadi: [S.dadi(0), S.dadi(1)], bug: [S.beetle(0), S.beetle(1)], crow: [S.crow(0), S.crow(1)],
  crate: [S.crate(false), S.crate(true)], spring: [S.spring(false), S.spring(true)], auto: [S.rickshaw(0), S.rickshaw(1)],
};

/* ---------- the level ---------- */
function makeLevel() {
  const row = (x, h, n, gap = 14) => Array.from({ length: n }, (_, i) => ({ x: x + i * gap, h }));
  const arc = (x, top = 62) => [-32, -16, 0, 16, 32].map((d) => ({ x: x + d, h: top - (d * d) / 32 }));
  return {
    pits: [[430, 462], [980, 1014], [1480, 1512], [1562, 1594], [2060, 2098]],
    platforms: [[610, 64, 40], [700, 56, 68], [1170, 70, 42], [1262, 62, 74], [1352, 56, 44], [1770, 70, 78], [1862, 64, 50], [2300, 60, 42]].map(([x, w, h], i) => ({ x, w, h, i })),
    crates: [[250, 50], [268, 50, 'chilli'], [860, 50], [1230, 50], [1660, 50, 'chilli'], [1678, 50], [2160, 50]].map(([x, h, gift]) => ({ x, h, gift, hit: 0 })),
    bugs: [340, 545, 800, 1110, 1405, 1712, 1965, 2245, 2430].map((x) => ({ x, home: x, dir: -1 })),
    crows: [[910, 52], [1310, 98], [1910, 78], [2210, 50]].map(([x, h]) => ({ x, h })),
    cones: [170, 385, 756, 1630, 2005, 2375].map((x) => ({ x })),
    springs: [1130, 1732].map((x) => ({ x, hit: 0 })),
    autos: [[1020, 44], [2110, 40]].map(([x, h]) => ({ x, home: x, h, dir: 1 })),
    coins: [...row(210, 14, 3), ...arc(446), ...row(612 - 22, 54, 4), ...row(700 - 20, 82, 4), ...arc(997), ...row(1146, 56, 4), ...row(1240, 88, 4), ...row(1336, 58, 3), ...arc(1496), ...arc(1578), ...row(1742, 92, 5), ...row(1842, 64, 4), ...arc(2079), ...row(2280, 56, 4), ...row(2480, 14, 5)],
  };
}

/* ---------- buildings ---------- */
const WALLS = [['#ffb5a0', '#e0806f'], ['#9fe0c8', '#69b59c'], ['#ffd98a', '#dba94f'], ['#f7a8c8', '#cb7399'], ['#a9c9ff', '#7799d8'], ['#d9b8f5', '#a884cc']];
const SIGNS = ['CHAI', 'DOSA', 'PAAN', 'XEROX', 'SWEETS', 'TAILOR', 'MEDICAL', 'IDLI', 'JUICE', 'BOOKS', 'SALON', 'MOBILES'];
function street() {
  const r = rnd(77), W = 1500, H = 150, cv = document.createElement('canvas');
  cv.width = W; cv.height = H;
  const c = cv.getContext('2d'), lights = [];
  let x = 0, n = 0;
  while (x < W - 40) {
    const w = 46 + Math.floor(r() * 30), h = 64 + Math.floor(r() * 62), y = H - h, [wall, shade] = WALLS[(n * 5 + Math.floor(r() * 2)) % 6];
    if (x + w > W - 4) break;
    px(c, INK, [x, y - 1, w, h + 1]); px(c, wall, [x + 1, y, w - 2, h]); px(c, shade, [x + w - 6, y, 5, h], [x + 1, y + 5, w - 2, 2]);
    px(c, '#fff8', [x + 1, y, w - 2, 1]); px(c, INK, [x - 1, y - 4, w + 2, 4]); px(c, '#fff4dd', [x, y - 3, w, 2]);
    if (r() > 0.45) { const tx = x + 6 + Math.floor(r() * (w - 28)); px(c, INK, [tx, y - 18, 14, 14]); px(c, '#3b4163', [tx + 1, y - 17, 12, 12]); px(c, '#7880ad', [tx + 2, y - 16, 2, 10]); px(c, INK, [tx + 3, y - 20, 8, 2]); } // water tank
    else if (r() > 0.4) { const ax = x + w - 14; px(c, INK, [ax, y - 22, 1, 18], [ax - 5, y - 20, 11, 1], [ax - 4, y - 16, 9, 1]); }
    const cols = Math.floor((w - 12) / 13);
    for (let wy = y + 12; wy < H - 46; wy += 18) for (let i = 0; i < cols; i++) {
      const wx = x + 7 + i * 13;
      px(c, INK, [wx, wy, 9, 11]); px(c, '#4c6fa8', [wx + 1, wy + 1, 7, 9]); px(c, '#a7d3f5', [wx + 1, wy + 1, 3, 3]); px(c, '#fff4dd', [wx - 1, wy + 11, 11, 1]);
      if (r() > 0.35) lights.push([wx + 1, wy + 1, 7, 9]);
      if (r() > 0.86) { px(c, '#e6ebf7', [wx, wy + 12, 9, 5]); px(c, '#98a2c4', [wx + 1, wy + 14, 5, 1]); }
    }
    const sign = SIGNS[n % SIGNS.length], sw = textWidth(sign) + 6, sx = x + Math.floor((w - sw) / 2), base = H - 38;
    px(c, INK, [x + 3, base, w - 6, 38]); px(c, '#3a2d4d', [x + 5, base + 12, w - 10, 26]);
    const [a, b] = pick(r, [['#e8343f', '#fff'], ['#23a6b8', '#fff'], ['#ffc233', '#d9447a'], ['#4a44c4', '#ffd23e']]);
    for (let i = 0; i < w - 6; i += 6) px(c, (i / 6) % 2 ? b : a, [x + 3 + i, base + 8, Math.min(6, w - 6 - i), 7], [x + 4 + i, base + 15, Math.min(4, Math.max(0, w - 7 - i)), 2]);
    px(c, a, [sx, base - 3, sw, 10]); text(c, sign, sx + 3, base, '#fff'); lights.push([x + 7, base + 19, w - 14, 12]);
    px(c, '#ff9d5c', [x + 8, base + 27, 4, 4], [x + 14, base + 25, 4, 6]); px(c, '#ffd23e', [x + 20, base + 27, 4, 4]); px(c, '#8a5a3b', [x + 6, base + 31, w - 12, 7]);
    x += w + (r() > 0.75 ? 14 : 1); n++;
  }
  return { cv, lights, W, H };
}
function skyline(seed, color, W, H) {
  const r = rnd(seed), cv = document.createElement('canvas');
  cv.width = W; cv.height = H;
  const c = cv.getContext('2d');
  for (let x = 0; x < W;) {
    const w = 14 + Math.floor(r() * 26), h = 18 + Math.floor(r() * (H - 34));
    if (r() > 0.82) for (let i = 0; i < 9; i++) px(c, color, [x + i * 2, H - 14 - i * 5, 38 - i * 4, 6], [x, H - 14, 38, 14]); // temple tower
    else { px(c, color, [x, H - h, w, h]); if (r() > 0.6) px(c, color, [x + 4, H - h - 7, 1, 7]); }
    x += w + Math.floor(r() * 8);
  }
  return cv;
}
function tint(cv, color) { const o = document.createElement('canvas'); o.width = cv.width; o.height = cv.height; const c = o.getContext('2d'); c.drawImage(cv, 0, 0); c.globalCompositeOperation = 'source-in'; c.fillStyle = color; c.fillRect(0, 0, o.width, o.height); return o; }
const FAR = skyline(9, '#fff', 700, 74), MID = skyline(31, '#fff', 820, 56), CITY = street();
const kitchenArt = S.sprite(108, 96, (c) => {
  px(c, '#e8343f', [4, 26, 100, 70]); px(c, '#b01f35', [96, 26, 8, 70], [4, 88, 100, 8]); px(c, '#ff7a6b', [4, 26, 100, 2]);
  px(c, '#fff4dd', [0, 20, 108, 7]); px(c, INK, [0, 27, 108, 1]);
  px(c, '#7a4a35', [80, 2, 12, 18]); px(c, '#a86d50', [78, 0, 16, 4]);
  px(c, INK, [8, 6, 66, 15]); px(c, '#ffd23e', [9, 7, 64, 13]); text(c, 'TOMATO', 13, 9, '#e8343f'); text(c, 'KITCHEN', 38, 9, INK); px(c, '#e8343f', [13, 16, 56, 1]);
  px(c, INK, [10, 44, 52, 30]); px(c, '#4a2b45', [12, 46, 48, 26]); px(c, '#ffb347', [12, 46, 48, 3]); px(c, '#8a5a3b', [6, 72, 60, 6]); px(c, '#c98550', [6, 72, 60, 2]);
  for (let i = 0; i < 10; i++) px(c, i % 2 ? '#fff' : '#23a6b8', [6 + i * 6, 34, 6, 9], [7 + i * 6, 43, 4, 2]);
  px(c, INK, [72, 48, 22, 48]); px(c, '#2f9e8f', [74, 50, 18, 46]); px(c, '#a7f0e4', [76, 53, 14, 16]); px(c, '#ffd23e', [88, 74, 2, 4]);
});
const homeArt = (open) => S.sprite(104, 118, (c) => {
  px(c, '#ffd98a', [4, 34, 96, 84]); px(c, '#dba94f', [92, 34, 8, 84]); px(c, '#d9447a', [0, 26, 104, 8]); px(c, '#ffa3c6', [0, 26, 104, 2]);
  px(c, '#d9447a', [20, 8, 64, 18]); px(c, '#ffe7b8', [23, 11, 58, 15]); px(c, INK, [44, 13, 16, 13]); px(c, '#a7d3f5', [45, 14, 14, 12]);
  for (const x of [10, 74]) { px(c, INK, [x, 46, 20, 22]); px(c, '#4c6fa8', [x + 1, 47, 18, 20]); px(c, '#a7d3f5', [x + 2, 48, 7, 8]); px(c, '#2f9e6e', [x - 1, 68, 22, 4]); px(c, '#e8343f', [x + 2, 65, 3, 3], [x + 9, 64, 3, 4], [x + 15, 65, 3, 3]); }
  px(c, INK, [38, 62, 28, 56]); px(c, open ? '#ffcf70' : '#4a44c4', [40, 64, 24, 54]); if (!open) { px(c, '#7f7af0', [43, 68, 8, 18], [54, 68, 8, 18]); px(c, '#ffd23e', [60, 92, 2, 3]); }
  px(c, '#fff', [44, 52, 16, 8]); text(c, 'HOME', 45, 54, INK); px(c, '#ff8a2b', [36, 58, 2, 4], [42, 60, 2, 3], [62, 60, 2, 3], [66, 58, 2, 4]);
});
const HOME = [homeArt(false), homeArt(true)];

/* ---------- skies from morning to night ---------- */
const SKIES = [
  { top: [86, 190, 255], low: [214, 244, 255], far: '#8fcdf5', mid: '#6fb3e6', night: 0 },
  { top: [92, 140, 235], low: [255, 214, 170], far: '#b7a3dc', mid: '#8d84cc', night: 0.12 },
  { top: [110, 60, 160], low: [255, 138, 96], far: '#a4589e', mid: '#74439a', night: 0.45 },
  { top: [22, 20, 66], low: [92, 62, 150], far: '#3b3180', mid: '#2a2466', night: 1 },
];
const LAYERS = SKIES.map((s) => ({ far: tint(FAR, s.far), mid: tint(MID, s.mid) }));

export function createGame(canvas) {
  // Drawn in memory, not on the graphics card: far quicker for thousands of tiny rectangles.
  const c = canvas.getContext('2d', { alpha: false, willReadFrequently: true });
  let W = 320, H = 200, scale = 3, last = 0, acc = 0, clock = 0;
  const g = {
    scene: 'title', x: -400, y: 0, vy: 0, speed: 0, cam: 0, sky: 0, skyTo: 0, hot: 5, coins: 0, bugs: 0, score: 0, inv: 0, turbo: 0, jumps: 0, stun: 0, landed: 0,
    hero: 'tomato', autopilot: true, right: false, left: false, hold: false, shake: 0, cooking: 0, bell: 0, door: 0, radar: null, level: makeLevel(), parts: [], pops: [], done: null, onChange: () => {},
  };
  const stars = Array.from({ length: 70 }, (_, i) => { const r = rnd(i * 97 + 13); return [r(), r(), r()]; });

  function size() {
    const b = canvas.parentElement.getBoundingClientRect();
    scale = Math.max(2, Math.min(Math.round(b.height / 205), Math.floor(b.width / 170)));
    W = Math.ceil(b.width / scale); H = Math.ceil(b.height / scale);
    GROUND = H > 260 ? Math.round(H * 0.25) : 40; // on phones the road runs behind the buttons
    canvas.width = W; canvas.height = H;
    canvas.style.width = `${W * scale}px`; canvas.style.height = `${H * scale}px`;
    c.imageSmoothingEnabled = false;
    draw();
  }
  const burst = (x, y, colors, n, power = 80, life = 0.7) => { for (let i = 0; i < n; i++) { const a = Math.random() * 6.28, v = power * (0.3 + Math.random() * 0.7); g.parts.push({ x, y, vx: Math.cos(a) * v, vy: Math.sin(a) * v + power * 0.5, life: life * (0.6 + Math.random() * 0.4), color: colors[i % colors.length], s: Math.random() > 0.6 ? 2 : 1 }); } };
  const pop = (s, x, y, color = '#fff') => g.pops.push({ s, x, y, life: 0.9, color });
  const add = (n) => { g.score += n; g.onChange(); };

  function jump() {
    if (g.scene !== 'ride' || g.jumps >= 2) return;
    g.vy = g.jumps ? 225 : 262;
    if (g.jumps) burst(g.x - 6, g.y + 2, ['#fff', '#cfe9ff'], 8, 50, 0.35);
    g.jumps++; g.hold = true;
    play('jump');
  }
  function hurt(why) {
    if (g.inv > 0 || g.turbo > 0) return;
    g.hot = Math.max(1, g.hot - 1); g.inv = 1.6; g.stun = 0.45; g.shake = calm ? 0 : 0.35;
    burst(g.x - 8, g.y + 18, ['#ffc233', '#e8343f', '#fff'], 12); pop(why, g.x, g.y + 40, '#ffb3b3');
    play('hurt'); g.onChange();
  }
  const take = (gift, x, y) => {
    if (gift === 'chilli') { g.turbo = 4.5; pop('TURBO!', x, y + 14, '#ff8080'); burst(x, y, ['#ff5a3c', '#ffd23e'], 18, 110); play('power'); add(300); }
    else { g.coins++; pop('+100', x, y + 8, '#ffe27a'); burst(x, y, ['#ffd23e', '#fff6bd'], 6, 55, 0.4); play('coin'); add(100); }
  };

  function ride(dt) {
    const L = g.level;
    if (g.autopilot) {
      const grounded = g.jumps === 0, look = 30 * (g.speed / 84);
      const ahead = [...L.pits.map((p) => p[0] - 4), ...L.cones.filter((o) => !o.gone).map((o) => o.x - 8), ...L.bugs.filter((o) => !o.gone).map((o) => o.x - 14), ...L.crates.filter((o) => !o.hit).map((o) => o.x + 8)].some((x) => x - g.x > 0 && x - g.x < look);
      if (grounded && ahead) jump();
      else if (g.jumps === 1 && g.vy < -60 && g.y < 26 && L.pits.some((p) => g.x > p[0] - 10 && g.x < p[1])) jump();
    }
    const want = (g.stun > 0 ? 45 : 86 + (g.right ? 34 : 0) - (g.left ? 36 : 0)) + (g.turbo > 0 ? 44 : 0);
    g.speed += (want - g.speed) * Math.min(1, dt * 6);
    g.x += g.speed * dt;
    const before = g.y;
    if (!g.hold && g.vy > 110) g.vy = 110; // a short tap is a short hop
    g.vy -= 640 * dt; g.y += g.vy * dt;
    const pit = L.pits.find((p) => g.x > p[0] + 5 && g.x < p[1] - 5);
    let floor = pit ? -999 : 0;
    const tops = [...L.platforms, ...L.autos.map((a) => ({ x: a.x, w: 38, h: 34, auto: a }))];
    for (const p of tops) if (Math.abs(g.x - p.x) < p.w / 2 + 5 && before >= p.h - 1 && g.y <= p.h) floor = Math.max(floor, p.h);
    if (g.vy <= 0 && g.y <= floor && before >= floor - 6) {
      if (g.vy < -150) { g.landed = 0.12; burst(g.x, floor + 1, ['#fff', '#e6d8c0'], 5, 30, 0.3); }
      g.y = floor; g.vy = 0; g.jumps = 0;
    } else if (g.jumps === 0 && g.vy < -40) g.jumps = 1;
    if (g.y < -46) { hurt('SPLASH!'); const p = L.pits.find((q) => g.x < q[1] + 20) ?? [0, g.x]; g.x = p[1] + 10; g.y = 62; g.vy = 60; g.jumps = 1; burst(p[1], 4, ['#7fd4ff', '#fff'], 16, 100); }
    for (const k of ['inv', 'turbo', 'stun', 'landed']) g[k] = Math.max(0, g[k] - dt);
    if (g.turbo > 0 && Math.random() < 0.5) g.parts.push({ x: g.x - 16, y: g.y + 6 + Math.random() * 8, vx: -50, vy: 12, life: 0.3, color: Math.random() > 0.5 ? '#ff5a3c' : '#ffd23e', s: 2 });
    else if (g.y === floor && Math.random() < 0.18) g.parts.push({ x: g.x - 14, y: g.y + 2, vx: -24, vy: 14, life: 0.35, color: '#fff', s: 1 });

    for (const o of L.coins) if (!o.gone && Math.abs(o.x - g.x) < 14 && Math.abs(o.h - g.y - 13) < 19) { o.gone = true; take('coin', o.x, o.h); }
    for (const o of L.crates) {
      if (!o.hit && g.vy > 0 && Math.abs(o.x - g.x) < 15 && g.y + 30 >= o.h && g.y + 24 < o.h + 12) { o.hit = 0.2; g.vy = -30; take(o.gift ?? 'coin', o.x, o.h + 22); }
      if (o.hit > 0.001) o.hit = Math.max(0.001, o.hit - dt);
    }
    for (const o of L.bugs) {
      if (o.gone) continue;
      o.x += o.dir * 16 * dt; if (Math.abs(o.x - o.home) > 26) o.dir = Math.sign(o.home - o.x);
      if (Math.abs(o.x - g.x) < 16 && g.y < 13 && g.y > -4) {
        if ((g.vy < -20 && g.y > 2) || g.turbo > 0) { o.gone = true; g.bugs++; g.vy = g.turbo > 0 ? g.vy : 190; g.jumps = 1; pop('SQUASH +200', o.x, 24, '#b8f58a'); burst(o.x, 6, ['#58c44c', '#b8f58a', INK], 16); play('stomp'); add(200); }
        else hurt('BUG!');
      }
    }
    for (const o of L.crows) { if (o.x - g.x < W * 0.8 && !o.gone) o.x -= 34 * dt; const y = o.h + Math.sin(clock * 3 + o.h) * 5; if (!o.gone && Math.abs(o.x - g.x) < 14 && Math.abs(y - g.y - 14) < 15) { if (g.vy < -20 && g.y > y - 4) { o.gone = true; g.vy = 210; g.jumps = 1; pop('+200', o.x, y, '#cfd6ff'); burst(o.x, y, ['#3c4270', '#6b73b0'], 14); play('stomp'); add(200); } else hurt('CAW!'); } }
    for (const o of L.cones) if (!o.gone && Math.abs(o.x - g.x) < 12 && g.y < 11 && g.y > -4) { hurt('BONK!'); o.gone = true; g.parts.push({ x: o.x, y: 10, vx: 130, vy: 190, life: 1.3, cone: true }); }
    for (const o of L.springs) { o.hit = Math.max(0, o.hit - dt); if (Math.abs(o.x - g.x) < 14 && g.y <= 9 && g.vy <= 0 && !o.hit) { o.hit = 0.25; g.vy = 385; g.jumps = 1; g.hold = true; play('boing'); pop('BOING!', o.x, 34, '#ffa3c6'); burst(o.x, 10, ['#ffd0e2', '#fff'], 10); } }
    g.sky = Math.max(0, Math.min(3, (g.x / LEN) * 3.25));
    if (g.x >= LEN - 34 && g.y <= 1) { g.x = LEN - 34; finish(); }
  }
  function finish() { const d = g.done; g.done = null; g.scene = 'arrived'; g.speed = 0; d?.(); }

  function step(dt) {
    clock += dt;
    if (g.scene === 'ride') ride(dt);
    else if (g.scene === 'toKitchen') { g.speed = 96; g.x += g.speed * dt; if (g.x >= -4) { g.x = -4; g.speed = 0; finish(); } }
    else if (g.scene !== 'arrived' && g.scene !== 'delivered') g.sky += (g.skyTo - g.sky) * dt;
    for (const a of g.level.autos) { a.x += a.dir * 13 * dt; if (Math.abs(a.x - a.home - 20) > 24) a.dir *= -1; }
    if (g.cooking && Math.random() < 0.25) g.parts.push({ x: -8 + Math.random() * 6, y: 98, vx: 6, vy: 22, life: 1.6, color: '#ffffffc0', s: 3, float: true });
    g.shake = Math.max(0, g.shake - dt); g.bell = Math.max(0, g.bell - dt);
    for (const p of g.parts) { p.x += p.vx * dt; p.y += p.vy * dt; if (!p.float) p.vy -= 260 * dt; p.life -= dt; }
    g.parts = g.parts.filter((p) => p.life > 0).slice(-260);
    for (const p of g.pops) { p.y += 26 * dt; p.life -= dt; }
    g.pops = g.pops.filter((p) => p.life > 0);
    if (g.scene === 'delivered' && !calm && Math.random() < 0.055) burst(LEN + (Math.random() - 0.4) * W * 0.8, 105 + Math.random() * 60, [['#ffd23e', '#fff'], ['#ff5a7a', '#ffd0e2'], ['#7dffea', '#fff'], ['#b8f58a', '#fff']][Math.floor(Math.random() * 4)], 34, 90, 1.1);
    const riding = g.scene === 'ride', want = riding || g.scene === 'arrived' || g.scene === 'delivered' ? Math.min(g.x - W * 0.3, LEN + 96 - W) : g.scene === 'title' ? clock * 14 % 1800 + 40 : -W * 0.5 - 20;
    g.cam += g.scene === 'title' ? want - g.cam : (want - g.cam) * Math.min(1, dt * (riding ? 9 : 5));
  }

  /* ---------- drawing ---------- */
  const X = (x) => Math.round(x - g.cam), Y = (y) => Math.round(H - GROUND - y);
  const put = (img, x, y, flip) => { // centred on x, standing on y
    const sx = X(x) - (img.width >> 1), sy = Y(y) - img.height + 1;
    if (sx > W || sx + img.width < 0) return;
    if (flip) { c.save(); c.translate(sx + img.width, sy); c.scale(-1, 1); c.drawImage(img, 0, 0); c.restore(); } else c.drawImage(img, sx, sy);
  };
  const tile = (img, speed, bottom, alpha = 1) => { c.globalAlpha = alpha; const off = ((g.cam * speed) % img.width + img.width) % img.width; for (let x = -off; x < W; x += img.width) c.drawImage(img, Math.round(x), H - GROUND - bottom - img.height); c.globalAlpha = 1; };

  function draw() {
    const i = Math.min(2, Math.floor(g.sky)), t = Math.min(1, g.sky - i), a = SKIES[i], b = SKIES[i + 1], night = a.night + (b.night - a.night) * t;
    const top = mix(a.top, b.top, t), low = mix(a.low, b.low, t), bands = 14, skyH = H - GROUND;
    for (let n = 0; n < bands; n++) { c.fillStyle = rgb(mix(top, low, n / (bands - 1))); const y = Math.floor((n * skyH) / bands), y2 = Math.floor(((n + 1) * skyH) / bands); c.fillRect(0, y, W, y2 - y); if (n) for (let x = (n % 2) * 2; x < W; x += 4) c.fillRect(x, y - 2, 2, 1); }
    if (night > 0.3) { for (const [sx, sy, sp] of stars) { if (!calm && Math.sin(clock * 2 + sp * 40) < -0.6) continue; px(c, `rgba(255,255,255,${Math.min(1, night)})`, [Math.floor(sx * W), Math.floor(sy * skyH * 0.6), sp > 0.85 ? 2 : 1, sp > 0.85 ? 2 : 1]); } }
    const sunY = Math.round(24 + Math.min(g.sky, 2.6) * 42), sunX = Math.round(W * 0.76);
    if (g.sky < 2.7) { disc(c, sunX, sunY, 15, `rgba(255,255,220,.35)`); disc(c, sunX, sunY, 11, g.sky > 1.4 ? '#ff7a4f' : '#fff0a0'); }
    if (night > 0.6) { disc(c, Math.round(W * 0.2), 30, 10, '#fff6d6'); disc(c, Math.round(W * 0.2) + 4, 27, 8, rgb(mix(top, low, 0.1))); }
    for (let n = 0; n < 6; n++) { const cw = 34 + (n % 3) * 12, x = ((n * 131 - g.cam * 0.12 - clock * 3) % (W + 90) + W + 90) % (W + 90) - 60, y = 14 + ((n * 29) % 54); c.globalAlpha = 0.9 - night * 0.65; px(c, '#fff', [Math.round(x), y + 4, cw, 6], [Math.round(x) + 6, y, cw - 16, 5], [Math.round(x) + 3, y + 9, cw - 8, 3]); px(c, '#d8ecff', [Math.round(x) + 4, y + 9, cw - 12, 2]); c.globalAlpha = 1; }
    if (night < 0.5) for (let n = 0; n < 3; n++) { const x = Math.round(((n * 190 + 70 - g.cam * 0.2) % (W + 60) + W + 60) % (W + 60) - 30), y = Math.round(40 + n * 14 + Math.sin(clock * 1.4 + n) * 5), col = ['#e8343f', '#ffd23e', '#d9447a'][n]; for (let k = 0; k < 6; k++) px(c, col, [x - k, y + k, k * 2 + 1, 1], [x - 5 + k, y + 6 + k, 11 - k * 2, 1]); px(c, '#fff', [x, y + 3, 1, 7]); for (let k = 0; k < 5; k++) px(c, col, [x + (k % 2), y + 13 + k * 3, 2, 2]); }
    const lift = Math.max(0, Math.round((H - 200) * 0.3)); // tall screens: raise the horizon
    for (const [k, al] of [[i, 1], [i + 1, t]]) if (al > 0.01) tile(LAYERS[k].far, 0.15, 52 + lift, al);
    if (lift) px(c, night > 0.5 ? SKIES[3].far : SKIES[i].far, [0, H - GROUND - 52 - lift, W, 52 + lift]);
    else px(c, SKIES[t > 0.5 ? i + 1 : i].far, [0, H - GROUND - 52, W, 52]);
    for (const [k, al] of [[i, 1], [i + 1, t]]) if (al > 0.01) tile(LAYERS[k].mid, 0.3, 40, al);
    px(c, SKIES[t > 0.5 ? i + 1 : i].mid, [0, H - GROUND - 40, W, 40]);

    const off = ((g.cam * 0.62) % CITY.W + CITY.W) % CITY.W;
    for (let x = -off; x < W; x += CITY.W) c.drawImage(CITY.cv, Math.round(x), H - GROUND - CITY.H);
    if (night > 0) { c.fillStyle = `rgba(26,18,84,${night * 0.5})`; c.fillRect(0, H - GROUND - CITY.H - 24, W, CITY.H + 24); c.globalAlpha = Math.min(1, night * 1.3); for (let x = -off; x < W; x += CITY.W) for (const [lx, ly, lw, lh] of CITY.lights) { const sx = Math.round(x + lx); if (sx > -40 && sx < W) px(c, '#ffd77a', [sx, H - GROUND - CITY.H + ly, lw, lh]); } c.globalAlpha = 1; }

    // road
    const G = H - GROUND, dark = night * 0.35;
    px(c, '#d8b48a', [0, G, W, 7]); px(c, '#fff0cf', [0, G, W, 1]); px(c, INK, [0, G + 7, W, 1]); px(c, '#555c82', [0, G + 8, W, GROUND]); px(c, '#3f4568', [0, G + 26, W, GROUND]);
    for (let x = -(((g.cam % 16) + 16) % 16); x < W; x += 16) px(c, '#b98e63', [Math.round(x), G + 2, 1, 5]);
    for (let x = -(((g.cam % 48) + 48) % 48); x < W; x += 48) px(c, '#ffd23e', [Math.round(x), G + 16, 24, 3]);
    for (const [p, q] of g.level.pits) { const x = X(p), w = Math.round(q - p); if (x > W || x + w < 0) continue; px(c, INK, [x - 1, G, w + 2, GROUND]); px(c, '#2b63b8', [x + 1, G + 12, w - 2, GROUND]); px(c, '#7fd4ff', [x + 3 + Math.round(Math.sin(clock * 3) * 2), G + 13, w - 12, 1], [x + 8, G + 18, 8, 1]); px(c, '#8a5a3b', [x - 3, G, 3, 9], [x + w, G, 3, 9]); }
    if (dark) { c.fillStyle = `rgba(20,14,70,${dark})`; c.fillRect(0, G, W, GROUND); }
    // strings of lights over the street
    for (let k = Math.floor(g.cam / 150) - 1; k < (g.cam + W) / 150 + 1; k++) {
      const x = X(k * 150); px(c, INK, [x, G - 98, 2, 98], [x - 5, G - 98, 12, 2]); px(c, '#fff3a6', [x - 6, G - 96, 4, 3], [x + 4, G - 96, 4, 3]);
      for (let n = 1; n < 15; n++) { const lx = x + n * 10, ly = G - 96 + Math.round(Math.sin((n / 15) * Math.PI) * 13); px(c, INK, [lx - 9, ly - 1, 9, 1]); px(c, ['#ff5a7a', '#ffd23e', '#7dffea', '#b8f58a'][n % 4], [lx, ly, 2, 3]); if (night > 0.3) { c.globalAlpha = 0.25 * night; px(c, '#fff3a6', [lx - 2, ly - 2, 6, 7]); c.globalAlpha = 1; } }
    }
    put(kitchenArt, -46, 0);
    if (g.scene !== 'title') { const kx = X(-46); c.save(); c.beginPath(); c.rect(kx - 42, Y(48), 48, 26); c.clip(); c.drawImage(ART.chef[g.cooking && Math.floor(clock * 5) % 2 ? 1 : 0], kx - 30, Y(46)); c.restore(); if (g.bell > 0 && Math.floor(g.bell * 12) % 2) text(c, 'READY!', kx - 34, Y(118), '#ffd23e', 2, INK); }
    put(HOME[g.door], LEN + 30, 0);
    const L = g.level, f2 = Math.floor(clock * 7) % 2;
    for (const p of L.platforms) { const x = X(p.x - p.w / 2), y = Y(p.h); if (x > W || x + p.w < -4) continue; const col = ['#e8343f', '#23a6b8', '#d9447a', '#4a44c4'][p.i % 4]; px(c, INK, [x - 1, y - 1, p.w + 2, 13]); for (let k = 0; k < p.w; k += 8) px(c, (k / 8) % 2 ? '#fff' : col, [x + k, y, Math.min(8, p.w - k), 9], [x + k + 1, y + 9, Math.min(6, p.w - k - 1), 2]); px(c, '#ffffff90', [x, y, p.w, 2]); px(c, INK, [x + 4, y + 12, 2, p.h - 12], [x + p.w - 6, y + 12, 2, p.h - 12]); }
    for (const o of L.autos) put(ART.auto[f2], o.x, 0, o.dir < 0);
    for (const o of L.springs) put(ART.spring[o.hit ? 1 : 0], o.x, 0);
    for (const o of L.cones) if (!o.gone) put(S.cone, o.x, 0);
    for (const o of L.crates) put(ART.crate[o.hit ? 1 : 0], o.x, o.h + (o.hit > 0.01 ? Math.round(Math.sin((o.hit / 0.2) * Math.PI) * 5) : 0));
    for (const o of L.coins) if (!o.gone) put(S.coin[Math.floor(clock * 8 + o.x / 14) % 4], o.x, o.h + 1);
    for (const o of L.bugs) if (!o.gone) put(ART.bug[f2], o.x, 0, o.dir > 0);
    for (const o of L.crows) if (!o.gone) put(ART.crow[f2], o.x, o.h + Math.sin(clock * 3 + o.h) * 5 - 6);
    if (g.scene === 'delivered') put(ART.dadi[Math.floor(clock * 4) % 2], LEN + 6, 0);
    if (g.scene !== 'title' && !(g.inv > 0 && Math.floor(clock * 16) % 2)) {
      const v = ART.veg[g.hero], img = g.stun > 0 ? v.ouch : v.ride[g.speed > 1 ? Math.floor(clock * 14) % 2 : 0], bob = g.speed > 1 && g.y === 0 ? Math.floor(clock * 8) % 2 : 0;
      c.fillStyle = 'rgba(20,14,50,.3)'; if (g.y >= 0) c.fillRect(X(g.x) - 14, G + 1, 28, 2);
      const sq = g.landed > 0 ? 2 : 0; c.drawImage(img, X(g.x) - 18, Y(g.y + bob) - 35 + sq, 36, 36 - sq);
      if (night > 0.5 && g.scene !== 'delivered') { c.fillStyle = `rgba(255,243,166,${night * 0.22})`; c.beginPath(); c.moveTo(X(g.x) + 14, Y(g.y) - 15); c.lineTo(X(g.x) + 66, Y(g.y) - 26); c.lineTo(X(g.x) + 66, Y(g.y) + 2); c.fill(); }
    }
    for (const p of g.parts) p.cone ? put(S.cone, p.x, p.y) : px(c, p.color, [X(p.x), Y(p.y), p.s, p.s]);
    for (const p of g.pops) text(c, p.s, X(p.x) - (textWidth(p.s) >> 1), Y(p.y), p.color, 1, INK);
    if (g.radar) radar(g.radar);
  }
  function radar(r) {
    const R = Math.min(46, Math.floor(W * 0.27)), cx = Math.round(W / 2), cy = Math.round(Math.max(R + 34, H * 0.36));
    disc(c, cx, cy, R + 4, INK); disc(c, cx, cy, R + 2, '#7dff9a'); disc(c, cx, cy, R, '#0f3a35');
    c.fillStyle = '#1d6b58'; for (const k of [0.33, 0.66]) for (let a = 0; a < 6.28; a += 0.09) c.fillRect(Math.round(cx + Math.cos(a) * R * k), Math.round(cy + Math.sin(a) * R * k), 1, 1);
    c.fillRect(cx - R, cy, R * 2, 1); c.fillRect(cx, cy - R, 1, R * 2);
    if (!r.chosen) for (let k = 0; k < 14; k++) { const a = clock * 3 - k * 0.05; c.fillStyle = `rgba(125,255,154,${0.6 - k * 0.04})`; for (let d = 3; d < R; d += 1) c.fillRect(Math.round(cx + Math.cos(a) * d), Math.round(cy + Math.sin(a) * d), 1, 1); }
    px(c, '#e8343f', [cx - 3, cy - 2, 7, 5]); px(c, '#ffd23e', [cx - 4, cy - 4, 9, 2]);
    r.riders.forEach((p, n) => {
      const x = Math.round(cx + (p.x / 1500) * R), y = Math.round(cy + (p.y / 1500) * R), chosen = n === r.chosen?.index;
      if (chosen) { c.fillStyle = '#ffd23e'; const m = 11 + (Math.floor(clock * 6) % 2) * 2; for (const [sx, sy] of [[-1, -1], [1, -1], [-1, 1], [1, 1]]) { c.fillRect(x + sx * m - (sx > 0 ? 4 : 0), y + sy * m, 5, 1); c.fillRect(x + sx * m, y + sy * m - (sy > 0 ? 4 : 0), 1, 5); } }
      const img = p.no ? ART.veg[p.veg].no : ART.veg[p.veg].head; c.globalAlpha = p.no ? 0.45 : 1; c.drawImage(img, x - 9, y - 11); c.globalAlpha = 1;
      if (p.no) text(c, 'NO', x - 3, y - 18, '#ff8080', 1, INK);
    });
    const s = r.chosen ? `${r.chosen.distance} M` : 'SCANNING'; const lw = textWidth(s, 2); px(c, INK, [cx - (lw >> 1) - 6, cy + R + 3, lw + 12, 18]); text(c, s, cx - (lw >> 1), cy + R + 7, r.chosen ? '#ffd23e' : '#7dff9a', 2);
  }

  function frame(now) {
    requestAnimationFrame(frame);
    const dt = Math.min(0.1, (now - last) / 1000); last = now; acc += dt;
    while (acc >= 1 / 60) { step(1 / 60); acc -= 1 / 60; }
    if (canvas.getBoundingClientRect().bottom > 0) draw();
  }
  new ResizeObserver(size).observe(canvas.parentElement);
  size();
  requestAnimationFrame((n) => { last = n; frame(n); });

  return Object.assign(g, {
    jump, burst, LEN,
    release: () => { g.hold = false; },
    progress: () => Math.max(0, Math.min(1, g.x / (LEN - 34))),
    reset() { Object.assign(g, { scene: 'kitchen', x: -400, y: 0, vy: 0, speed: 0, sky: 0, skyTo: 0, hot: 5, coins: 0, bugs: 0, score: 0, inv: 0, turbo: 0, jumps: 0, stun: 0, cooking: 0, door: 0, radar: null, level: makeLevel(), parts: [], pops: [], autopilot: true, right: false, left: false, hold: false }); g.total = g.level.coins.length + g.level.crates.filter((o) => !o.gift).length; g.onChange(); },
    toKitchen: () => new Promise((ok) => { g.x = -W * 0.5 - 60; g.scene = 'toKitchen'; g.done = ok; }),
    ride: () => new Promise((ok) => { g.scene = 'ride'; g.speed = 20; g.done = ok; }),
    delivered() { g.scene = 'delivered'; g.door = 1; g.x = LEN - 34; g.speed = 0; if (!calm) burst(LEN, 60, ['#ffd23e', '#e8343f', '#7dffea', '#fff', '#b8f58a'], 80, 150, 1.6); play('win'); },
  });
}
