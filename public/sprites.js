/** Every picture in the game is drawn here in code, one pixel at a time. */
export const INK = '#1a1c2c';
const FONT = { A: '25755', B: '65656', C: '34443', D: '65556', E: '74647', F: '74644', G: '34553', H: '55755', I: '72227', J: '11152', K: '55655', L: '44447', M: '57755', N: '65555', O: '25552', P: '65644', Q: '25563', R: '65655', S: '34216', T: '72222', U: '55557', V: '55552', W: '55775', X: '55255', Y: '55222', Z: '71247', 0: '75557', 1: '26227', 2: '61247', 3: '61216', 4: '55711', 5: '74616', 6: '34757', 7: '71222', 8: '75757', 9: '75716', '!': '22202', '?': '61202', '+': '02720', '-': '00700', '.': '00002', ':': '02020', '/': '11244', "'": '22000' };
export function text(c, s, x, y, color = '#fff', size = 1, shadow) {
  if (shadow) text(c, s, x + size, y + size, shadow, size);
  c.fillStyle = color;
  for (const ch of String(s).toUpperCase()) {
    const g = FONT[ch];
    if (g) for (let r = 0; r < 5; r++) for (let b = 0; b < 3; b++) if (+g[r] & (4 >> b)) c.fillRect(Math.round(x) + b * size, Math.round(y) + r * size, size, size);
    x += 4 * size;
  }
}
export const textWidth = (s, size = 1) => String(s).length * 4 * size - size;

export const px = (c, color, ...rects) => { c.fillStyle = color; for (const [x, y, w = 1, h = 1] of rects) c.fillRect(x, y, w, h); };
export function disc(c, cx, cy, r, color) {
  c.fillStyle = color;
  for (let y = -Math.ceil(r); y <= r; y++) {
    const w = Math.floor(Math.sqrt(Math.max(0, r * r - y * y)) + 0.35);
    c.fillRect(cx - w, cy + y, w * 2 + 1, 1);
  }
}
/** A small canvas with a one pixel dark outline added around whatever was drawn. */
export function sprite(w, h, draw, outline = INK) {
  const cv = document.createElement('canvas');
  cv.width = w + 2; cv.height = h + 2;
  const c = cv.getContext('2d');
  c.translate(1, 1);
  draw(c);
  if (outline) {
    const img = c.getImageData(0, 0, cv.width, cv.height), d = img.data, W = cv.width;
    const solid = (x, y) => x >= 0 && y >= 0 && x < W && y < cv.height && d[(y * W + x) * 4 + 3] > 0;
    const edge = [];
    for (let y = 0; y < cv.height; y++) for (let x = 0; x < W; x++)
      if (!solid(x, y) && (solid(x - 1, y) || solid(x + 1, y) || solid(x, y - 1) || solid(x, y + 1))) edge.push([x - 1, y - 1]);
    px(c, outline, ...edge);
  }
  return cv;
}

/** The riders are vegetables. The tomato is ours. */
const VEG = {
  tomato: { skin: '#e8343f', dark: '#b01f35', lite: '#ff8080', coat: '#4a44c4' },
  lemon: { skin: '#ffd23e', dark: '#d99a1c', lite: '#fff3a6', coat: '#d9447a' },
  brinjal: { skin: '#8c4bb8', dark: '#5d2c86', lite: '#c88fe8', coat: '#2f9e6e' },
  carrot: { skin: '#ff8a2b', dark: '#cf5a12', lite: '#ffc07a', coat: '#2b7fd1' },
  onion: { skin: '#e58bb0', dark: '#b5557f', lite: '#ffd0e2', coat: '#3c4a7a' },
};
function head(c, v, cx, cy, mood = 'happy') {
  disc(c, cx, cy, 7, v.skin);
  px(c, v.dark, [cx - 5, cy + 5, 10, 1], [cx - 3, cy + 6, 6, 1], [cx - 7, cy + 1, 1, 3], [cx - 6, cy + 3, 1, 2]);
  px(c, v.lite, [cx - 4, cy - 5, 3, 1], [cx - 5, cy - 4, 2, 2]);
  px(c, '#3fae4a', [cx - 4, cy - 7, 9, 2], [cx - 1, cy - 9, 2, 3], [cx - 5, cy - 6, 2, 1], [cx + 4, cy - 6, 2, 1]);
  px(c, '#7fe06a', [cx - 3, cy - 7, 3, 1]);
  px(c, '#fff', [cx, cy - 3, 3, 4], [cx + 4, cy - 3, 3, 4]);
  px(c, INK, [cx + 1, cy - 2, 2, 3], [cx + 5, cy - 2, 2, 3]);
  if (mood === 'happy') px(c, INK, [cx + 1, cy + 3, 5, 1], [cx + 2, cy + 4, 3, 1]);
  if (mood === 'ouch') px(c, INK, [cx + 2, cy + 3, 3, 3]);
  if (mood === 'no') px(c, INK, [cx + 1, cy + 4, 5, 1]);
}
export function riderSprite(name, frame = 0, mood = 'happy') {
  const v = VEG[name];
  return sprite(34, 34, (c) => {
    px(c, '#ffc233', [0, 9, 10, 11]); px(c, '#e08e12', [0, 18, 10, 2], [8, 9, 2, 11]); px(c, '#fff4c9', [1, 10, 6, 1]); // bag
    disc(c, 4, 14, 2, '#e8343f');
    px(c, v.coat, [10, 15, 8, 9]); px(c, '#0004', [10, 21, 8, 3]); px(c, '#ffe27a', [10, 18, 8, 1]);
    px(c, '#2d3154', [12, 23, 8, 3], [18, 23, 3, 5]); // leg
    px(c, '#23c4b0', [3, 25, 20, 4], [23, 17, 3, 11], [2, 24, 6, 3]); px(c, '#7ff0e0', [4, 25, 12, 1]); px(c, '#128a80', [4, 28, 19, 1]);
    px(c, INK, [6, 23, 9, 2], [21, 15, 6, 2]); px(c, '#fff3a6', [26, 18, 2, 3]);
    px(c, v.coat, [16, 16, 6, 3]); px(c, v.skin, [21, 16, 2, 2]);
    for (const x of [6, 26]) {
      disc(c, x, 30, 3, '#2b2d42'); px(c, '#cfd6e6', [x, 30]);
      px(c, '#8d95b0', ...(frame ? [[x - 1, 29], [x + 1, 31]] : [[x + 1, 29], [x - 1, 31]]));
    }
    head(c, v, 15, 9, mood);
  });
}
export const headSprite = (name, mood) => sprite(17, 19, (c) => head(c, VEG[name], 8, 10, mood));

export const chef = (arm) => sprite(20, 26, (c) => {
  px(c, '#fff', [4, 0, 12, 5], [3, 1, 14, 3], [5, 5, 10, 3]); px(c, '#d9e0f0', [5, 7, 10, 1], [8, 1, 1, 4], [12, 1, 1, 4]);
  px(c, '#b8703f', [5, 8, 10, 8]); px(c, INK, [7, 10, 1, 2], [12, 10, 1, 2]); px(c, '#3a2030', [6, 13, 8, 2], [5, 12, 2, 1], [13, 12, 2, 1]);
  px(c, '#fff', [3, 16, 14, 10]); px(c, '#e8343f', [8, 16, 4, 2]); px(c, '#c7d0e4', [9, 20, 1, 1], [9, 23, 1, 1]);
  px(c, '#b8703f', [arm ? 17 : 16, arm ? 13 : 18, 3, 3]);
});
export const dadi = (wave) => sprite(20, 28, (c) => {
  disc(c, 9, 6, 6, '#e6e8f2'); disc(c, 9, 1, 2, '#e6e8f2');
  px(c, '#c98550', [5, 5, 9, 8]); px(c, INK, [6, 8, 3, 2], [11, 8, 3, 2], [9, 8, 2, 1]); px(c, '#bfe9ff', [7, 8, 1, 1], [12, 8, 1, 1]); px(c, '#e8343f', [9, 5, 2, 2], [8, 11, 4, 1]);
  px(c, '#d9447a', [3, 13, 13, 15]); px(c, '#ffd23e', [3, 25, 13, 2], [4, 13, 3, 10]); px(c, '#a82c5c', [12, 16, 2, 9]);
  px(c, '#c98550', wave ? [16, 7, 3, 3] : [16, 17, 3, 3]); px(c, '#d9447a', wave ? [15, 10, 3, 5] : [15, 14, 3, 4]);
});
export const beetle = (f) => sprite(18, 13, (c) => {
  disc(c, 9, 6, 6, '#58c44c'); px(c, '#2f8a3c', [9, 0, 1, 11], [4, 9, 11, 2]); px(c, '#b8f58a', [5, 2, 3, 1], [4, 3, 1, 2]);
  px(c, '#2b2d42', [1, 5, 4, 5]); px(c, '#fff', [1, 6, 2, 2]); px(c, '#e8343f', [1, 7, 1, 1]);
  px(c, INK, ...(f ? [[4, 11, 2, 2], [9, 11, 2, 2], [14, 11, 2, 1]] : [[5, 11, 2, 1], [10, 11, 2, 2], [13, 11, 2, 2]]));
});
export const crow = (f) => sprite(20, 13, (c) => {
  px(c, '#3c4270', [5, 5, 11, 4], [15, 6, 4, 2]); px(c, '#3c4270', [2, 4, 5, 5]); px(c, '#ffb02e', [0, 6, 2, 2]); px(c, '#fff', [3, 5, 2, 2]); px(c, INK, [3, 5]);
  px(c, '#6b73b0', ...(f ? [[8, 0, 6, 5], [10, 0, 6, 2]] : [[8, 7, 6, 5], [10, 11, 5, 1]]));
});
export const cone = sprite(12, 14, (c) => { px(c, '#ff7a2b', [5, 0, 2, 3], [4, 3, 4, 4], [3, 7, 6, 5]); px(c, '#fff', [4, 5, 4, 2], [3, 9, 6, 1]); px(c, '#d4551a', [0, 12, 12, 2]); });
export const crate = (used) => sprite(16, 16, (c) => {
  px(c, used ? '#8a7a72' : '#ffc233', [0, 0, 16, 16]); px(c, used ? '#6d5f59' : '#e08e12', [0, 13, 16, 3], [13, 0, 3, 16]); px(c, used ? '#a1938b' : '#fff0ad', [0, 0, 16, 1], [0, 0, 1, 16]);
  if (!used) { disc(c, 7, 8, 4, '#e8343f'); px(c, '#3fae4a', [5, 3, 5, 2], [7, 2, 1, 1]); px(c, '#ff9d9d', [5, 6, 2, 1]); }
});
export const coin = [7, 5, 2, 5].map((w) => sprite(9, 11, (c) => { const x = Math.floor((9 - w) / 2); px(c, '#ffd23e', [x, 1, w, 9], [x + (w > 2 ? 1 : 0), 0, Math.max(1, w - 2), 11]); if (w > 4) px(c, '#c47f0c', [x + 1, 3, w - 2, 1], [x + 1, 5, w - 2, 1], [x + 2, 7, 1, 1], [x + 3, 8, 1, 1]); px(c, '#fff6bd', [x, 2, 1, 4]); }));
export const chilli = sprite(13, 12, (c) => { px(c, '#e8343f', [2, 3, 6, 4], [5, 6, 5, 3], [9, 8, 3, 2], [11, 10, 2, 1]); px(c, '#ff9d9d', [3, 4, 3, 1]); px(c, '#3fae4a', [1, 1, 4, 3], [0, 0, 2, 2]); });
export const spring = (hit) => sprite(20, hit ? 7 : 11, (c) => { const h = hit ? 7 : 11; px(c, '#d9447a', [0, 0, 20, 3]); px(c, '#ffd0e2', [1, 0, 18, 1]); px(c, '#cfd6e6', ...(hit ? [[5, 4, 10, 1]] : [[4, 4, 12, 1], [6, 6, 8, 1], [4, 8, 12, 1]])); px(c, '#6b4a2f', [1, 3, 2, h - 3], [17, 3, 2, h - 3]); });
export const rickshaw = (f) => sprite(46, 34, (c) => {
  px(c, '#2fa84f', [2, 14, 40, 14]); px(c, '#1d7a3a', [2, 25, 40, 3]); px(c, '#ffd23e', [4, 2, 34, 12], [36, 6, 5, 8]); px(c, '#d99a1c', [4, 11, 34, 2]);
  px(c, '#26304f', [9, 6, 10, 9], [23, 6, 10, 9]); px(c, '#ffffff', [3, 1, 34, 2]); px(c, '#fff3a6', [41, 17, 3, 4]); px(c, '#fff', [6, 18, 14, 4]);
  for (const x of [9, 35]) { disc(c, x, 29, 4, '#2b2d42'); disc(c, x, 29, 1, '#cfd6e6'); px(c, '#8d95b0', f ? [x - 2, 29] : [x + 2, 29]); }
});

/** Bosses for the "break it" arena, 44 pixels tall. */
export const BOSS = {
  twins: (f) => sprite(52, 44, (c) => { for (const [x, y] of [[15, 24 + f], [36, 24 - f]]) { disc(c, x, y, 13, '#58c44c'); disc(c, x - 3, y - 4, 6, '#8fe36d'); px(c, '#2f8a3c', [x - 8, y + 9, 17, 3]); px(c, '#fff', [x - 8, y - 4, 6, 7], [x + 1, y - 4, 6, 7]); px(c, INK, [x - 8, y - 2, 3, 4], [x + 1, y - 2, 3, 4], [x - 6, y + 6, 10, 2], [x - 8, y - 17, 2, 6], [x + 5, y - 17, 2, 6]); px(c, '#fff', [x - 4, y + 6, 2, 2]); } }),
  forger: (f) => sprite(48, 44, (c) => { disc(c, 24, 25, 16, '#8c4bb8'); disc(c, 19, 19, 7, '#b57ad8'); px(c, INK, [12, 6, 24, 4], [16, 0, 16, 7]); px(c, '#e8343f', [16, 5, 16, 2]); px(c, '#fff', [12, 17, 8, 7], [24, 17, 8, 7]); px(c, INK, [12, 19, 4, 5], [24, 19, 4, 5], [10, 15, 10, 2], [24, 15, 10, 2], [10, 28, 12, 3], [23, 28, 12, 3], [8, 26, 3, 3], [34, 26, 3, 3]); disc(c, 5, 34 - f * 2, 5, '#ffd23e'); px(c, '#c47f0c', [3, 32 - f * 2, 5, 1], [3, 34 - f * 2, 5, 1], [5, 36 - f * 2, 1, 2]); }),
  echo: (f) => sprite(46, 44, (c) => { disc(c, 28, 17, 13, '#5f8fe0'); px(c, '#5f8fe0', [15, 17, 27, 18]); disc(c, 18, 17, 14, '#c9e6ff'); px(c, '#c9e6ff', [4, 17, 29, 20 + f]); px(c, '#c9e6ff', [4, 36, 5, 5], [14, 36, 5, 5 - f], [25, 36, 6, 5]); px(c, INK, [8, 14, 5, 7], [19, 14, 5, 7], [11, 26, 9, 6]); px(c, '#fff', [9, 15, 2, 2], [20, 15, 2, 2]); px(c, '#ff9dbb', [5, 23, 4, 2], [23, 23, 4, 2]); }),
  skipper: (f) => sprite(46, 46, (c) => { px(c, '#ff8a2b', [12, 0, 6, 15], [25, 0 + f * 2, 6, 15]); px(c, '#ffd0a6', [14, 3, 2, 9], [27, 3 + f * 2, 2, 9]); disc(c, 21, 24, 13, '#ff8a2b'); px(c, '#fff', [10, 18, 7, 7], [21, 18, 7, 7], [16, 31, 3, 4], [20, 31, 3, 4]); px(c, INK, [10, 20, 4, 5], [21, 20, 4, 5], [14, 29, 10, 2]); disc(c, 37, 33, 7, '#fff'); px(c, '#e8343f', [37, 28, 1, 6], [37, 33, 4, 1]); px(c, '#cfd6e6', [12, 38, 18, 2], [14, 41, 14, 1], [12, 43, 18, 2]); }),
  snoop: (f) => sprite(46, 44, (c) => { disc(c, 23, 21, 18, '#fff'); px(c, '#ffb3c1', [8, 13, 5, 1], [9, 28, 6, 1], [33, 30, 5, 1], [34, 12, 4, 1]); disc(c, 17 + f * 3, 21, 9, '#23a6b8'); disc(c, 16 + f * 3, 21, 5, INK); px(c, '#fff', [11 + f * 3, 16, 4, 4]); px(c, '#d9447a', [8, 2, 30, 6], [5, 6, 6, 4], [35, 6, 6, 4]); px(c, '#d9447a', [10, 38, 4, 6], [31, 38, 4, 6]); }),
};
export const tower = sprite(48, 78, (c) => {
  px(c, '#8b93c9', [6, 14, 36, 64]); px(c, '#a9b1e4', [6, 14, 8, 64]); px(c, '#666eaa', [34, 14, 8, 64]);
  px(c, '#8b93c9', [2, 4, 8, 12], [14, 4, 8, 12], [26, 4, 8, 12], [38, 4, 8, 12], [2, 12, 44, 6]); px(c, '#666eaa', [2, 17, 44, 2]);
  for (const y of [26, 38, 50]) { px(c, '#2b2f55', [12, y, 24, 8]); px(c, '#7dff9a', [14, y + 3, 3, 2]); px(c, '#ffd23e', [19, y + 3, 3, 2]); px(c, '#5a62a0', [25, y + 3, 9, 2]); }
  px(c, '#4a3020', [17, 62, 14, 16]); px(c, '#ffd23e', [28, 70, 2, 2]);
});
