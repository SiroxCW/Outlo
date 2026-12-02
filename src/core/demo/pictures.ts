import { deflateSync } from 'node:zlib';
import type { Random } from './random';

// Pictures for the demo mail, painted here so the demo needs no files and no network: landscapes
// for personal mail, a chart for reports, a sketch of a web page for design mail and a banner
// for newsletters. They depend only on the random given, so a message always shows the same.

type Color = readonly [number, number, number];

const hex = (value: string): Color => [
  parseInt(value.slice(1, 3), 16),
  parseInt(value.slice(3, 5), 16),
  parseInt(value.slice(5, 7), 16),
];
const clamp = (value: number, low = 0, high = 1) => Math.min(high, Math.max(low, value));
const mix = (a: Color, b: Color, t: number): Color => [
  a[0] + (b[0] - a[0]) * t,
  a[1] + (b[1] - a[1]) * t,
  a[2] + (b[2] - a[2]) * t,
];
const smooth = (t: number) => t * t * (3 - 2 * t);

// A colour along stops from 0 to 1.
function gradient(stops: readonly (readonly [number, Color])[], t: number): Color {
  const at = clamp(t);
  for (let index = 1; index < stops.length; index++) {
    const [end, to] = stops[index]!;
    const [start, from] = stops[index - 1]!;
    if (at <= end) return mix(from, to, smooth((at - start) / (end - start || 1)));
  }
  return stops.at(-1)![1];
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const chunk = new Uint8Array(12 + data.length);
  const view = new DataView(chunk.buffer);
  view.setUint32(0, data.length);
  chunk.set(Buffer.from(type, 'latin1'), 4);
  chunk.set(data, 8);
  view.setUint32(8 + data.length, crc32(chunk.subarray(4, 8 + data.length)));
  return chunk;
}

export class Canvas {
  private readonly pixels: Float32Array;

  constructor(
    readonly width: number,
    readonly height: number,
  ) {
    this.pixels = new Float32Array(width * height * 3);
  }

  get(x: number, y: number): Color {
    const at =
      (clamp(Math.round(y), 0, this.height - 1) * this.width +
        clamp(Math.round(x), 0, this.width - 1)) *
      3;
    return [this.pixels[at]!, this.pixels[at + 1]!, this.pixels[at + 2]!];
  }

  // Lays a colour over a pixel, as far as it covers it.
  paint(x: number, y: number, color: Color, cover = 1): void {
    if (cover <= 0 || x < 0 || y < 0 || x >= this.width || y >= this.height) return;
    const at = (y * this.width + x) * 3;
    const keep = 1 - Math.min(cover, 1);
    for (let channel = 0; channel < 3; channel++) {
      this.pixels[at + channel] = this.pixels[at + channel]! * keep + color[channel]! * (1 - keep);
    }
  }

  fill(paint: (x: number, y: number) => Color): void {
    for (let y = 0; y < this.height; y++) {
      for (let x = 0; x < this.width; x++) this.paint(x, y, paint(x, y));
    }
  }

  // A shape given by its distance from the edge, negative inside, with smooth edges.
  private shape(
    left: number,
    top: number,
    right: number,
    bottom: number,
    distance: (x: number, y: number) => number,
    color: Color,
    alpha: number,
  ): void {
    for (let y = Math.max(0, Math.floor(top)); y < Math.min(this.height, Math.ceil(bottom)); y++) {
      for (let x = Math.max(0, Math.floor(left)); x < Math.min(this.width, Math.ceil(right)); x++) {
        this.paint(x, y, color, clamp(0.5 - distance(x + 0.5, y + 0.5)) * alpha);
      }
    }
  }

  rect(x: number, y: number, w: number, h: number, color: Color, radius = 0, alpha = 1): void {
    const r = Math.min(radius, w / 2, h / 2);
    const cx = x + w / 2;
    const cy = y + h / 2;
    this.shape(
      x - 1,
      y - 1,
      x + w + 1,
      y + h + 1,
      (px, py) => {
        const qx = Math.abs(px - cx) - (w / 2 - r);
        const qy = Math.abs(py - cy) - (h / 2 - r);
        return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
      },
      color,
      alpha,
    );
  }

  // A soft patch that fades out towards its edge, as a cloud or mist.
  blob(cx: number, cy: number, rx: number, ry: number, color: Color, alpha: number): void {
    for (
      let y = Math.max(0, Math.floor(cy - ry * 2));
      y < Math.min(this.height, cy + ry * 2);
      y++
    ) {
      for (
        let x = Math.max(0, Math.floor(cx - rx * 2));
        x < Math.min(this.width, cx + rx * 2);
        x++
      ) {
        const d = ((x + 0.5 - cx) / rx) ** 2 + ((y + 0.5 - cy) / ry) ** 2;
        this.paint(x, y, color, Math.exp(-d * 1.5) * alpha);
      }
    }
  }

  circle(cx: number, cy: number, radius: number, color: Color, alpha = 1): void {
    this.shape(
      cx - radius - 1,
      cy - radius - 1,
      cx + radius + 1,
      cy + radius + 1,
      (px, py) => Math.hypot(px - cx, py - cy) - radius,
      color,
      alpha,
    );
  }

  line(x1: number, y1: number, x2: number, y2: number, width: number, color: Color): void {
    const half = width / 2;
    const dx = x2 - x1;
    const dy = y2 - y1;
    const length = dx * dx + dy * dy || 1;
    this.shape(
      Math.min(x1, x2) - half - 1,
      Math.min(y1, y2) - half - 1,
      Math.max(x1, x2) + half + 1,
      Math.max(y1, y2) + half + 1,
      (px, py) => {
        const t = clamp(((px - x1) * dx + (py - y1) * dy) / length);
        return Math.hypot(px - x1 - t * dx, py - y1 - t * dy) - half;
      },
      color,
      1,
    );
  }

  // Everything below a ridge line, which gives the height for each column.
  below(ridge: (x: number) => number, color: (x: number, y: number) => Color): void {
    for (let x = 0; x < this.width; x++) {
      const top = ridge(x + 0.5);
      for (let y = Math.max(0, Math.floor(top)); y < this.height; y++) {
        this.paint(x, y, color(x, y), clamp(y + 1 - top));
      }
    }
  }

  png(): Uint8Array {
    const stride = this.width * 3;
    const bytes = new Uint8Array(this.pixels.length);
    for (let index = 0; index < bytes.length; index++) {
      bytes[index] = clamp(Math.round(this.pixels[index]!), 0, 255);
    }
    // Each row is stored as the difference to its neighbours (Paeth), which packs gradients well.
    const raw = new Uint8Array(this.height * (stride + 1));
    for (let y = 0; y < this.height; y++) {
      const row = y * stride;
      const out = y * (stride + 1);
      raw[out] = 4;
      for (let i = 0; i < stride; i++) {
        const a = i >= 3 ? bytes[row + i - 3]! : 0;
        const b = y > 0 ? bytes[row - stride + i]! : 0;
        const c = i >= 3 && y > 0 ? bytes[row - stride + i - 3]! : 0;
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        const predicted = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
        raw[out + 1 + i] = (bytes[row + i]! - predicted) & 0xff;
      }
    }
    const header = new Uint8Array(13);
    const view = new DataView(header.buffer);
    view.setUint32(0, this.width);
    view.setUint32(4, this.height);
    header.set([8, 2, 0, 0, 0], 8);
    const parts = [
      new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      pngChunk('IHDR', header),
      pngChunk('IDAT', deflateSync(raw, { level: 9 })),
      pngChunk('IEND', new Uint8Array()),
    ];
    const png = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
    let offset = 0;
    for (const part of parts) {
      png.set(part, offset);
      offset += part.length;
    }
    return png;
  }
}

// A mountain ridge: a few waves of falling size, sharp at the top. Heights from 0 to 1.
function ridgeOf(random: Random, roughness: number) {
  const waves = Array.from({ length: 6 }, (_, index) => ({
    frequency: (0.006 + random.next() * 0.004) * 2.1 ** index,
    phase: random.next() * Math.PI * 2,
    amplitude: 1 / 2.1 ** index,
  }));
  const total = waves.reduce((sum, wave) => sum + wave.amplitude, 0);
  return (x: number) => {
    let sum = 0;
    for (const [index, wave] of waves.entries()) {
      const value = Math.sin(x * wave.frequency + wave.phase);
      // The large waves give the shape, the small ones sharp peaks and notches.
      sum += (index === 0 ? value * 0.5 + 0.5 : 1 - Math.abs(value) * roughness) * wave.amplitude;
    }
    return sum / total;
  };
}

export type LandscapeKind = 'coast' | 'mountains' | 'lake';

// A photo of a landscape, as someone would send from a trip.
export function paintLandscape(kind: LandscapeKind, random: Random, width = 600, height = 360) {
  const canvas = new Canvas(width, height);
  return kind === 'coast'
    ? paintCoast(canvas, random)
    : paintMountains(canvas, random, kind === 'lake');
}

function paintCoast(canvas: Canvas, random: Random): Canvas {
  const { width, height } = canvas;
  const horizon = height * 0.6;
  const sunX = width * (0.25 + random.next() * 0.25);
  const sunY = horizon - height * 0.08;
  const sky = [
    [0, hex('#24264f')],
    [0.45, hex('#8e4a78')],
    [0.78, hex('#ec8a5a')],
    [1, hex('#ffd49a')],
  ] as const;
  const sea = [
    [0, hex('#e48f68')],
    [0.25, hex('#8c5574')],
    [1, hex('#1f2246')],
  ] as const;
  canvas.fill((x, y) => {
    const glow = Math.exp(-((x - sunX) ** 2 + (y - sunY) ** 2) / (height * height * 0.035));
    if (y < horizon) return mix(gradient(sky, y / horizon), hex('#ffe6b0'), glow * 0.75);
    const depth = (y - horizon) / (height - horizon);
    const spread = 14 + depth * 90;
    const shimmer = 0.5 + 0.5 * Math.sin(y * 1.3 + Math.sin(x * 0.07 + y * 0.3) * 2.5);
    const path = Math.exp(-(((x - sunX) / spread) ** 2)) * shimmer * (1 - depth * 0.6);
    return mix(gradient(sea, depth), hex('#ffd9a0'), clamp(path * 0.85 + glow * 0.3));
  });
  canvas.circle(sunX, sunY, height * 0.06, hex('#fff3d6'));

  // A headland on the right, dark against the evening sky, and its shadow in the water.
  const shape = ridgeOf(random, 0.4);
  const start = width * (0.58 + random.next() * 0.1);
  const rise = (x: number) => {
    const along = (x - start) / (width - start);
    if (along <= 0) return 0;
    return smooth(clamp(along * 2.2)) * (0.35 + shape(x) * 0.65) * height * 0.2;
  };
  const land = hex('#2c2240');
  for (let x = 0; x < width; x++) {
    const top = horizon - rise(x + 0.5);
    for (let y = Math.max(0, Math.floor(top)); y < Math.ceil(horizon); y++) {
      canvas.paint(x, y, land, clamp(y + 1 - top) * clamp(horizon - y));
    }
    const shadow = rise(x + 0.5) * 0.6;
    for (let y = Math.ceil(horizon); y < horizon + shadow; y++) {
      canvas.paint(x, y, land, 0.55 * (1 - (y - horizon) / shadow) + 0.15);
    }
  }
  return canvas;
}

function paintMountains(canvas: Canvas, random: Random, evening: boolean): Canvas {
  const { width, height } = canvas;
  const horizon = height * (evening ? 0.62 : 0.7);
  const sky = evening
    ? ([
        [0, hex('#34416e')],
        [0.55, hex('#9c7f9e')],
        [1, hex('#f4c3a0')],
      ] as const)
    : ([
        [0, hex('#4f98d3')],
        [0.65, hex('#a9d3ef')],
        [1, hex('#e6f3fa')],
      ] as const);
  const haze = gradient(sky, 0.95);
  canvas.fill((_x, y) => gradient(sky, y / horizon));
  if (!evening) {
    // Soft clouds, each a few blurred patches.
    for (let index = 0; index < 3; index++) {
      const cx = width * (0.1 + random.next() * 0.8);
      const cy = height * (0.08 + random.next() * 0.16);
      for (let patch = 0; patch < 4; patch++) {
        canvas.blob(
          cx + (patch - 1.5) * 26,
          cy + random.next() * 6,
          34 + random.next() * 20,
          10 + random.next() * 5,
          hex('#ffffff'),
          0.7,
        );
      }
    }
  }

  // Ridges from far to near, the far ones pale with distance.
  const layers = evening
    ? ['#8a7ea8', '#625f8d', '#424669', '#272c47']
    : ['#9db9d3', '#6f93b6', '#4d7396', '#3d6448'];
  layers.forEach((color, index) => {
    const ridge = ridgeOf(random, 0.5 + index * 0.08);
    const peak = horizon - height * (0.5 - index * 0.06);
    const valley = horizon - height * (0.2 - index * 0.06) + (evening ? 0 : index * 8);
    const top = (x: number) => valley - (valley - peak) * ridge(x);
    // Mist gathers in the valleys, so each ridge stands out against the one in front of it.
    canvas.below(top, (_x, y) =>
      mix(
        hex(color),
        haze,
        smooth(clamp((y - peak) / (valley + height * 0.12 - peak))) * (0.6 - index * 0.12),
      ),
    );
  });

  if (evening) {
    // The lake mirrors what is above it, darker and broken by small waves.
    const waterline = horizon + height * 0.04;
    const mirrored = new Canvas(width, height);
    for (let y = 0; y < height; y++)
      for (let x = 0; x < width; x++) mirrored.paint(x, y, canvas.get(x, y));
    for (let y = Math.ceil(waterline); y < height; y++) {
      const depth = (y - waterline) / (height - waterline);
      for (let x = 0; x < width; x++) {
        const ripple = Math.sin(y * 0.8 + Math.sin(x * 0.04) * 3) * (0.5 + depth * 3);
        const source = mirrored.get(x + ripple, 2 * waterline - y);
        canvas.paint(x, y, mix(source, hex('#1b2140'), 0.2 + depth * 0.5));
      }
    }
    canvas.rect(0, waterline - 0.5, width, 1.5, hex('#f3c9a8'), 0, 0.3);
  } else {
    // A meadow in front.
    const meadow = ridgeOf(random, 0.05);
    canvas.below(
      (x) => height * 0.86 - meadow(x) * height * 0.06,
      (_x, y) => mix(hex('#6a9a45'), hex('#3d6c2d'), clamp((y - height * 0.8) / (height * 0.2))),
    );
  }
  return canvas;
}

const BLUE = hex('#0f6cbd');
const LIGHT_BLUE = hex('#9cc3e8');
const ORANGE = hex('#ca5010');
const TEXT = hex('#bdbdbd');

// A chart of four quarters, this year against last year, with the target as a line.
export function paintChart(random: Random, width = 600, height = 320) {
  const canvas = new Canvas(width, height);
  canvas.fill(() => hex('#ffffff'));
  // The legend: a colour and a line where its words would be.
  [BLUE, LIGHT_BLUE, ORANGE].forEach((color, index) => {
    const x = 32 + index * 120;
    canvas.rect(x, 22, 12, 12, color, 3);
    canvas.rect(x + 20, 25, 70, 6, TEXT, 3);
  });
  const left = 56;
  const right = width - 24;
  const top = 60;
  const bottom = height - 40;
  for (let line = 0; line <= 4; line++) {
    const y = bottom - ((bottom - top) * line) / 4;
    canvas.rect(left, y, right - left, 1, line === 0 ? hex('#a0a0a0') : hex('#ececec'));
    canvas.rect(20, y - 3, 24, 6, TEXT, 3);
  }
  const quarters = 4;
  const slot = (right - left) / quarters;
  const points: [number, number][] = [];
  let level = 0.45 + random.next() * 0.1;
  for (let quarter = 0; quarter < quarters; quarter++) {
    const last = level;
    level = clamp(level + 0.04 + random.next() * 0.12, 0, 0.95);
    const center = left + slot * (quarter + 0.5);
    const bar = slot * 0.26;
    const heightOf = (value: number) => (bottom - top) * value;
    canvas.rect(
      center - bar - 3,
      bottom - heightOf(last * 0.92),
      bar,
      heightOf(last * 0.92),
      LIGHT_BLUE,
      4,
    );
    canvas.rect(center + 3, bottom - heightOf(level), bar, heightOf(level), BLUE, 4);
    canvas.rect(center - 14, bottom + 14, 28, 6, TEXT, 3);
    points.push([center, bottom - heightOf(0.5 + quarter * 0.1)]);
  }
  points.forEach(([x, y], index) => {
    const next = points[index + 1];
    if (next) canvas.line(x, y, next[0], next[1], 3, ORANGE);
  });
  for (const [x, y] of points) {
    canvas.circle(x, y, 6, ORANGE);
    canvas.circle(x, y, 3, hex('#ffffff'));
  }
  return canvas;
}

// A sketch of a web page in a browser window, as a designer would send it for review.
export function paintPageSketch(random: Random, width = 600, height = 380) {
  const canvas = new Canvas(width, height);
  const brand = random.pick([hex('#0f6cbd'), hex('#038387'), hex('#8764b8'), hex('#ca5010')]);
  canvas.fill(() => hex('#eef0f3'));
  const frame = { x: 20, y: 18, w: width - 40, h: height - 36 };
  canvas.rect(frame.x + 2, frame.y + 4, frame.w, frame.h, hex('#c9ccd3'), 10, 0.6);
  canvas.rect(frame.x, frame.y, frame.w, frame.h, hex('#ffffff'), 10);
  canvas.rect(frame.x, frame.y, frame.w, 30, hex('#e3e5ea'), 10);
  canvas.rect(frame.x, frame.y + 20, frame.w, 10, hex('#e3e5ea'));
  ['#ff5f57', '#febc2e', '#28c840'].forEach((color, index) =>
    canvas.circle(frame.x + 16 + index * 16, frame.y + 15, 5, hex(color)),
  );
  canvas.rect(frame.x + 80, frame.y + 8, frame.w - 160, 14, hex('#ffffff'), 7);

  // The navigation, the large picture on top and three boxes below it.
  const inner = frame.x + 20;
  const innerWidth = frame.w - 40;
  const nav = frame.y + 42;
  canvas.rect(inner, nav, 22, 22, brand, 6);
  for (let link = 0; link < 4; link++)
    canvas.rect(inner + innerWidth - 230 + link * 58, nav + 8, 42, 6, TEXT, 3);
  const heroTop = nav + 36;
  const heroHeight = 140;
  const deep = mix(brand, hex('#1b1f3b'), 0.35);
  for (let y = Math.floor(heroTop); y < heroTop + heroHeight; y++) {
    for (let x = inner; x < inner + innerWidth; x++) {
      const t = (x - inner) / innerWidth + (y - heroTop) / heroHeight / 3;
      canvas.paint(x, y, mix(brand, deep, clamp(t)));
    }
  }
  canvas.rect(inner + 24, heroTop + 34, 190, 14, hex('#ffffff'), 7, 0.95);
  canvas.rect(inner + 24, heroTop + 58, 150, 14, hex('#ffffff'), 7, 0.95);
  canvas.rect(inner + 24, heroTop + 84, 200, 6, hex('#ffffff'), 3, 0.6);
  canvas.rect(inner + 24, heroTop + 96, 170, 6, hex('#ffffff'), 3, 0.6);
  canvas.rect(inner + 24, heroTop + 112, 76, 18, hex('#ffffff'), 9);
  canvas.circle(inner + innerWidth - 110, heroTop + 70, 52, hex('#ffffff'), 0.16);
  canvas.circle(inner + innerWidth - 60, heroTop + 40, 26, hex('#ffffff'), 0.22);
  const cardTop = heroTop + heroHeight + 14;
  const cardWidth = (innerWidth - 24) / 3;
  for (let card = 0; card < 3; card++) {
    const x = inner + card * (cardWidth + 12);
    canvas.rect(x, cardTop, cardWidth, 74, hex('#f4f5f8'), 8);
    canvas.circle(x + 22, cardTop + 22, 10, mix(brand, hex('#ffffff'), 0.55));
    canvas.rect(x + 14, cardTop + 42, cardWidth - 40, 6, TEXT, 3);
    canvas.rect(x + 14, cardTop + 54, cardWidth - 60, 6, TEXT, 3);
  }
  return canvas;
}

// The banner at the top of a newsletter, in colours of its own.
export function paintBanner(random: Random, width = 600, height = 150) {
  const canvas = new Canvas(width, height);
  const [from, to] = random.pick([
    [hex('#0f6cbd'), hex('#6b3fa0')],
    [hex('#038387'), hex('#0b5a8c')],
    [hex('#ca5010'), hex('#c3325f')],
    [hex('#107c10'), hex('#038387')],
  ] as const);
  canvas.fill((x, y) => mix(from, to, clamp((x / width) * 0.8 + (y / height) * 0.2)));
  for (let index = 0; index < 6; index++) {
    canvas.circle(
      width * (0.45 + random.next() * 0.6),
      height * random.next(),
      20 + random.next() * 70,
      hex('#ffffff'),
      0.08 + random.next() * 0.1,
    );
  }
  // Lines where the title would be.
  canvas.rect(36, 44, 230, 18, hex('#ffffff'), 9, 0.95);
  canvas.rect(36, 72, 170, 10, hex('#ffffff'), 5, 0.7);
  canvas.rect(36, 90, 120, 10, hex('#ffffff'), 5, 0.7);
  return canvas;
}
