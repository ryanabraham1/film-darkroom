// The shaders of the video side. A picture travels between them as working log values (see spaces.ts), with its
// coverage, or a node's selection, in alpha.
import { REC2020_P3, SRGB_REC2020, P3_SRGB, invert, BASE_K, BASE_N, BASE_TOP, type Mat3 } from '../engine/color'
import { Layout } from '../engine/layout'
import { TABLE, TABLE_HIGH, TABLE_LOW, WORK_WGSL } from './spaces'

const f = (v: number) => (Number.isInteger(v) ? `${v}.0` : `${v}`)
const m3 = (m: Mat3) => `mat3x3f(${[0, 3, 6, 1, 4, 7, 2, 5, 8].map((i) => f(m[i])).join(', ')})`
const REC2020_SRGB = invert(SRGB_REC2020)!

const HEAD = '@compute @workgroup_size(8, 8) fn main(@builtin(global_invocation_id) id: vec3u) {'

/** Row matrices kept as nine numbers in a parameter block. */
const MATRIX = `
fn by(m: ptr<storage, array<f32, 9>, read>, v: vec3f) -> vec3f {
  return vec3f(dot(v, vec3f((*m)[0], (*m)[1], (*m)[2])), dot(v, vec3f((*m)[3], (*m)[4], (*m)[5])), dot(v, vec3f((*m)[6], (*m)[7], (*m)[8])));
}
`

const NOISES = `
fn hash(p: vec2f, seed: f32) -> f32 {
  var q = vec2u(vec2i(floor(p)) + 65536) + vec2u(u32(seed) * 7919u, u32(seed) * 104729u);
  q = q * 1664525u + 1013904223u;
  q.x += q.y * 1664525u; q.y += q.x * 1664525u;
  q ^= q >> vec2u(16u);
  q.x += q.y * 1664525u;
  return f32(q.x ^ (q.x >> 16u)) / 4294967295.0;
}
fn clump(p: vec2f, seed: f32) -> f32 {
  let i = floor(p); let t = fract(p); let s = t * t * (3.0 - 2.0 * t);
  return mix(mix(hash(i, seed), hash(i + vec2f(1.0, 0.0), seed), s.x), mix(hash(i + vec2f(0.0, 1.0), seed), hash(i + 1.0, seed), s.x), s.y) - 0.5;
}
`

/** Working values to the finished picture's own code values and back, in Rec. 709 with the app's tone curve. */
const DISPLAY = WORK_WGSL + `
const TO_709 = ${m3(REC2020_SRGB)};
const FROM_709 = ${m3(SRGB_REC2020)};
fn encode(v: vec3f) -> vec3f { let c = max(v, vec3f(0.0)); return select(1.055 * pow(c, vec3f(1.0 / 2.4)) - 0.055, c * 12.92, c <= vec3f(0.0031308)); }
fn decode(v: vec3f) -> vec3f { let c = max(v, vec3f(0.0)); return select(pow((c + 0.055) / 1.055, vec3f(2.4)), c / 12.92, c <= vec3f(0.04045)); }
fn tone(x: vec3f) -> vec3f { let p = pow(max(x, vec3f(0.0)), vec3f(${f(BASE_N)})); return min(${f(BASE_TOP)} * p / (p + ${f(BASE_K)}), vec3f(1.0)); }
fn untone(y: vec3f) -> vec3f { let v = clamp(y, vec3f(0.0), vec3f(1.0)); return pow(${f(BASE_K)} * v / (${f(BASE_TOP)} - v), vec3f(${f(1 / BASE_N)})); }
// Colors outside the primaries are drawn towards gray, only as far as it takes.
fn inside(c: vec3f) -> vec3f {
  let gray = max(dot(c, vec3f(0.2126, 0.7152, 0.0722)), 0.0);
  let low = min(c.r, min(c.g, c.b));
  if (low >= 0.0) { return c; }
  return max(mix(vec3f(gray), c, gray / max(gray - low, 1e-6)), vec3f(0.0));
}
fn shown(work: vec3f) -> vec3f { return encode(tone(inside(TO_709 * from_work(work)))); }
fn unshown(code: vec3f) -> vec3f { return to_work(FROM_709 * untone(decode(code))); }
`

// --- In -----------------------------------------------------------------------------------------------------------

export const FRAME = new Layout('Frame', [
  'w', 'h', 'outW', 'outH', 'kind', 'deep', 'peak', 'offY', 'offU', 'offV', 'strideY', 'strideU', 'strideV', 'subX', 'subY', 'turn', 'flip',
  'kr', 'kb', 'full', ['matrix', 9], 'cropX', 'cropY',
])

/** A decoder's planes, straight from its memory, so that log footage arrives with the numbers the camera wrote. */
export const FRAME_SHADER = FRAME.wgsl + WORK_WGSL + MATRIX + `
@group(0) @binding(0) var<storage, read> P: Frame;
@group(0) @binding(1) var<storage, read> bytes: array<u32>;
@group(0) @binding(2) var<storage, read> table: array<f32>;
@group(0) @binding(3) var target_: texture_storage_2d<rgba16float, write>;
fn at(byte: u32) -> f32 {
  let word = bytes[byte >> 2u] >> ((byte & 3u) * 8u);
  return select(f32(word & 0xffu), f32(word & 0xffffu), P.deep > 0.5) / P.peak;
}
fn plane(off: f32, stride: f32, x: i32, y: i32, w: i32, h: i32, step: u32, plus: u32) -> f32 {
  let p = vec2u(vec2i(clamp(x, 0, w - 1), clamp(y, 0, h - 1)));
  let size = select(1u, 2u, P.deep > 0.5);
  return at(u32(off) + p.y * u32(stride) + (p.x * step + plus) * size);
}
fn chroma(q: vec2f) -> vec2f {
  let size = vec2i(vec2f(ceil(P.w / P.subX), ceil(P.h / P.subY)));
  let p = q / vec2f(P.subX, P.subY) - 0.5;
  let i = vec2i(floor(p)); let t = fract(p);
  var v = vec2f(0.0);
  for (var k = 0; k < 4; k++) {
    let o = vec2i(k & 1, k >> 1);
    let w = select(1.0 - t.x, t.x, o.x == 1) * select(1.0 - t.y, t.y, o.y == 1);
    if (P.kind == 1.0) { v += w * vec2f(plane(P.offU, P.strideU, i.x + o.x, i.y + o.y, size.x, size.y, 2u, 0u), plane(P.offU, P.strideU, i.x + o.x, i.y + o.y, size.x, size.y, 2u, 1u)); }
    else { v += w * vec2f(plane(P.offU, P.strideU, i.x + o.x, i.y + o.y, size.x, size.y, 1u, 0u), plane(P.offV, P.strideV, i.x + o.x, i.y + o.y, size.x, size.y, 1u, 0u)); }
  }
  return v;
}
fn look(v: f32) -> f32 {
  let x = clamp(v, 0.0, 1.0) * ${f(TABLE - 1)};
  let i = min(u32(x), ${TABLE - 2}u);
  return mix(table[i], table[i + 1u], x - f32(i));
}
fn code(q: vec2f) -> vec3f {
  let p = vec2i(floor(q));
  let w = i32(P.w); let h = i32(P.h);
  if (P.kind == 2.0) { return vec3f(plane(P.offY, P.strideY, p.x, p.y, w, h, 4u, 0u), plane(P.offY, P.strideY, p.x, p.y, w, h, 4u, 1u), plane(P.offY, P.strideY, p.x, p.y, w, h, 4u, 2u)); }
  if (P.kind == 3.0) { return vec3f(plane(P.offY, P.strideY, p.x, p.y, w, h, 4u, 2u), plane(P.offY, P.strideY, p.x, p.y, w, h, 4u, 1u), plane(P.offY, P.strideY, p.x, p.y, w, h, 4u, 0u)); }
  var y = plane(P.offY, P.strideY, p.x, p.y, w, h, 1u, 0u);
  var uv = chroma(q);
  if (P.full > 0.5) { uv -= 128.0 / 255.0; } else { y = (y - 16.0 / 255.0) * (255.0 / 219.0); uv = (uv - 128.0 / 255.0) * (255.0 / 224.0); }
  let r = y + uv.y * 2.0 * (1.0 - P.kr);
  let b = y + uv.x * 2.0 * (1.0 - P.kb);
  return vec3f(r, (y - P.kr * r - P.kb * b) / (1.0 - P.kr - P.kb), b);
}
${HEAD}
  let out = vec2f(P.outW, P.outH);
  if (any(vec2f(id.xy) >= out)) { return; }
  // Larger footage is averaged down, not skipped through.
  let turned = P.turn == 90.0 || P.turn == 270.0;
  let size = select(vec2f(P.w, P.h), vec2f(P.h, P.w), turned);
  let step = size / out;
  let n = clamp(vec2i(ceil(step - 0.01)), vec2i(1), vec2i(4));
  var c = vec3f(0.0);
  for (var j = 0; j < n.y; j++) { for (var i = 0; i < n.x; i++) {
    var uv = (vec2f(id.xy) + (vec2f(vec2i(i, j)) + 0.5) / vec2f(n)) / out;
    if (P.flip > 0.5) { uv.x = 1.0 - uv.x; }
    if (P.turn == 90.0) { uv = vec2f(uv.y, 1.0 - uv.x); } else if (P.turn == 180.0) { uv = 1.0 - uv; } else if (P.turn == 270.0) { uv = vec2f(1.0 - uv.y, uv.x); }
    c += code(uv * vec2f(P.w, P.h));
  } }
  c /= f32(n.x * n.y);
  let light = from_work(vec3f(look(c.r), look(c.g), look(c.b)));
  textureStore(target_, id.xy, vec4f(to_work(by(&P.matrix, light)), 1.0));
}`

/** An ordinary picture (a still image, a title) into the working space. Its color is not multiplied by its alpha. */
export const PICTURE = new Layout('Picture', ['outW', 'outH', ['matrix', 9]])
export const PICTURE_SHADER = PICTURE.wgsl + WORK_WGSL + MATRIX + `
@group(0) @binding(0) var<storage, read> P: Picture;
@group(0) @binding(1) var source: texture_2d<f32>;
@group(0) @binding(2) var<storage, read> table: array<f32>;
@group(0) @binding(3) var smooth_: sampler;
@group(0) @binding(4) var target_: texture_storage_2d<rgba16float, write>;
fn look(v: f32) -> f32 {
  let x = clamp(v, 0.0, 1.0) * ${f(TABLE - 1)};
  let i = min(u32(x), ${TABLE - 2}u);
  return mix(table[i], table[i + 1u], x - f32(i));
}
${HEAD}
  let out = vec2f(P.outW, P.outH);
  if (any(vec2f(id.xy) >= out)) { return; }
  let step = vec2f(textureDimensions(source)) / out;
  let n = clamp(vec2i(ceil(step * 0.5)), vec2i(1), vec2i(6));
  var c = vec4f(0.0);
  for (var j = 0; j < n.y; j++) { for (var i = 0; i < n.x; i++) {
    c += textureSampleLevel(source, smooth_, (vec2f(id.xy) + (vec2f(vec2i(i, j)) + 0.5) / vec2f(n)) / out, 0.0);
  } }
  c /= f32(n.x * n.y);
  let code = c.rgb / max(c.a, 1e-4);
  let light = from_work(vec3f(look(code.r), look(code.g), look(code.b)));
  textureStore(target_, id.xy, vec4f(to_work(by(&P.matrix, light)), c.a));
}`

// --- A node's selection -------------------------------------------------------------------------------------------

/** Hue in degrees, saturation from 0 to about 1, and brightness of a working color. */
const HCL = `
const LUMA = vec3f(0.26, 0.64, 0.1);
fn hcl(c: vec3f) -> vec3f {
  let a = c.r - 0.5 * (c.g + c.b);
  let b = 0.8660254 * (c.g - c.b);
  // The angle of nothing is undefined on some GPUs, and grays have none.
  var h = degrees(atan2(b, select(a, 1.0, a == 0.0 && b == 0.0)));
  if (h < 0.0) { h += 360.0; }
  return vec3f(h, length(vec2f(a, b)) * 2.6, dot(c, LUMA));
}
fn unhcl(v: vec3f) -> vec3f {
  let s = v.y / 2.6; let h = radians(v.x);
  let a = s * cos(h); let b = s * sin(h);
  let c = vec3f(a * 0.6666667, -a / 3.0 + b * 0.5773503, -a / 3.0 - b * 0.5773503);
  return c + (v.z - dot(c, LUMA));
}
`
export const KEY = new Layout('Key', [
  'outW', 'outH', 'keyer', 'keyInvert', 'hue', 'hueWidth', 'hueSoft', 'satLow', 'satHigh', 'satSoft', 'lumLow', 'lumHigh', 'lumSoft', 'black', 'white',
  'windows', 'subject', 'outer',
])
export const WINDOW_STRIDE = 16
export const KEY_SHADER = KEY.wgsl + HCL + `
@group(0) @binding(0) var<storage, read> P: Key;
@group(0) @binding(1) var<storage, read> W: array<f32>;
@group(0) @binding(2) var<storage, read> points: array<vec2f>;
@group(0) @binding(3) var source: texture_2d<f32>;
@group(0) @binding(4) var cutout: texture_2d<f32>;
@group(0) @binding(5) var other: texture_2d<f32>;
@group(0) @binding(6) var smooth_: sampler;
@group(0) @binding(7) var target_: texture_storage_2d<rgba16float, write>;
fn band(v: f32, low: f32, high: f32, soft: f32) -> f32 {
  let s = max(soft, 0.004);
  return smoothstep(low - s, low + 0.001, v) * (1.0 - smoothstep(high - 0.001, high + s, v));
}
fn window(i: u32, p: vec2f) -> f32 {
  let o = i * ${WINDOW_STRIDE}u;
  let d0 = p - vec2f(W[o + 1u], W[o + 2u]);
  let turn = W[o + 5u];
  let d = vec2f(d0.x * cos(turn) + d0.y * sin(turn), -d0.x * sin(turn) + d0.y * cos(turn));
  let half = max(vec2f(W[o + 3u], W[o + 4u]), vec2f(1e-4));
  let soft = W[o + 6u];
  var v = 0.0;
  if (W[o] < 0.5) {
    let r = length(d / half);
    v = 1.0 - smoothstep(1.0 - soft, 1.0 + soft * 0.5 + 0.004, r);
  } else if (W[o] < 1.5) {
    let q = abs(d) - half;
    let far = length(max(q, vec2f(0.0))) + min(max(q.x, q.y), 0.0);
    let s = soft * min(half.x, half.y);
    v = 1.0 - smoothstep(-s, s * 0.5 + 0.002, far);
  } else if (W[o] < 2.5) {
    v = 1.0 - smoothstep(-half.y * max(soft, 0.01), half.y * max(soft, 0.01), d.y);
  } else {
    // A drawn path: how far its nearest edge is, and which side of it this is.
    let first = u32(W[o + 10u]); let count = u32(W[o + 11u]);
    if (count < 3u) { return 0.0; }
    var near = 1e9; var within = false;
    var b = points[first + count - 1u];
    for (var k = 0u; k < count; k++) {
      let a = points[first + k];
      let e = b - a; let w = d - a;
      let g = w - e * clamp(dot(w, e) / max(dot(e, e), 1e-9), 0.0, 1.0);
      near = min(near, dot(g, g));
      if ((a.y > d.y) != (b.y > d.y) && d.x < (b.x - a.x) * (d.y - a.y) / (b.y - a.y) + a.x) { within = !within; }
      b = a;
    }
    let far = select(sqrt(near), -sqrt(near), within);
    let s = soft * 0.2 + 0.0015;
    v = 1.0 - smoothstep(-s, s, far);
  }
  if (W[o + 8u] > 0.5) { v = 1.0 - v; }
  return v * W[o + 7u];
}
${HEAD}
  let size = vec2f(P.outW, P.outH);
  if (any(vec2f(id.xy) >= size)) { return; }
  let uv = (vec2f(id.xy) + 0.5) / size;
  var key = 1.0;
  if (P.keyer > 0.5) {
    let v = hcl(textureLoad(source, id.xy, 0).rgb);
    let away = abs(fract((v.x - P.hue) / 360.0 + 0.5) - 0.5) * 360.0;
    var h = 1.0 - smoothstep(P.hueWidth * 0.5 - 0.01, P.hueWidth * 0.5 + max(P.hueSoft, 0.1), away);
    if (P.hueWidth >= 359.0) { h = 1.0; } else { h *= smoothstep(0.008, 0.05, v.y); }
    key = h * band(v.y, P.satLow, select(P.satHigh, 9.0, P.satHigh > 0.995), P.satSoft) * band(v.z, select(P.lumLow, -9.0, P.lumLow < 0.005), select(P.lumHigh, 9.0, P.lumHigh > 0.995), P.lumSoft);
    key = clamp((key - P.black) / max(P.white - P.black, 0.01), 0.0, 1.0);
    if (P.keyInvert > 0.5) { key = 1.0 - key; }
  }
  var shape = 1.0;
  let n = u32(P.windows);
  if (n > 0u) {
    let p = vec2f(uv.x * size.x / size.y, uv.y);
    // The first window decides where the selection starts from: nothing, or everything it then takes away from.
    shape = select(0.0, 1.0, W[9u] > 0.5);
    for (var i = 0u; i < n; i++) {
      let v = window(i, p);
      let op = W[i * ${WINDOW_STRIDE}u + 9u];
      if (op < 0.5) { shape = 1.0 - (1.0 - shape) * (1.0 - v); } else if (op < 1.5) { shape *= 1.0 - v; } else { shape *= v; }
    }
  }
  if (P.subject > 0.5) {
    let v = textureSampleLevel(cutout, smooth_, uv, 0.0).r;
    shape *= select(v, 1.0 - v, P.subject > 1.5);
  }
  if (P.outer > 0.0) { shape *= clamp(textureSampleLevel(other, smooth_, uv, 0.0).a * P.outer, 0.0, 1.0); }
  textureStore(target_, id.xy, vec4f(key, shape, 0.0, 1.0));
}`

// --- Blurs and denoising ------------------------------------------------------------------------------------------

/** One direction of a Gaussian. The first also shrinks the picture and, for glow and halation, keeps only its light. */
export const SOFTEN = new Layout('Soften', ['dx', 'dy', 'sigma', 'mode', 'edge', 'gain'])
export const SOFTEN_SHADER = SOFTEN.wgsl + WORK_WGSL + `
@group(0) @binding(0) var<storage, read> P: Soften;
@group(0) @binding(1) var source: texture_2d<f32>;
@group(0) @binding(2) var smooth_: sampler;
@group(0) @binding(3) var target_: texture_storage_2d<rgba16float, write>;
fn take(uv: vec2f) -> vec4f {
  let c = textureSampleLevel(source, smooth_, uv, 0.0);
  if (P.mode < 0.5) { return c; }
  let light = from_work(c.rgb) * P.gain;
  let top = max(light.r, max(light.g, light.b));
  let from_ = from_work(vec3f(P.edge)).x;
  return vec4f(light * smoothstep(from_ * 0.6, from_ * 1.6, top) * min(1.0, 14.0 / max(top, 1e-4)), c.a);
}
${HEAD}
  let size = vec2f(textureDimensions(target_));
  if (any(vec2f(id.xy) >= size)) { return; }
  let uv = (vec2f(id.xy) + 0.5) / size;
  let step = vec2f(P.dx, P.dy) / size;
  let n = i32(ceil(P.sigma * 2.6));
  var sum = vec4f(0.0); var weight = 0.0;
  for (var i = -n; i <= n; i++) {
    let w = exp(-0.5 * f32(i * i) / max(P.sigma * P.sigma, 0.01));
    sum += take(uv + step * f32(i)) * w; weight += w;
  }
  textureStore(target_, id.xy, sum / weight);
}`

export const CLEAN = new Layout('Clean', ['step', 'luma', 'color', 'past', 'motion'])
/** Smooths brightness and color apart, across what looks alike nearby, and over the frames before where nothing moved. */
export const CLEAN_SHADER = CLEAN.wgsl + `
@group(0) @binding(0) var<storage, read> P: Clean;
@group(0) @binding(1) var source: texture_2d<f32>;
@group(0) @binding(2) var past1: texture_2d<f32>;
@group(0) @binding(3) var past2: texture_2d<f32>;
@group(0) @binding(4) var past3: texture_2d<f32>;
@group(0) @binding(5) var target_: texture_storage_2d<rgba16float, write>;
const TO = mat3x3f(0.25, 0.5, -0.25, 0.5, 0.0, 0.5, 0.25, -0.5, -0.25);
fn ycc(c: vec3f) -> vec3f { return TO * c; }
fn rgb(v: vec3f) -> vec3f { return vec3f(v.x + v.y - v.z, v.x + v.z, v.x - v.y - v.z); }
fn load(p: vec2i, size: vec2i) -> vec4f { return textureLoad(source, clamp(p, vec2i(0), size - 1), 0); }
${HEAD}
  let size = vec2i(textureDimensions(target_));
  let p = vec2i(id.xy);
  if (any(p >= size)) { return; }
  let raw = load(p, size);
  if (P.past > 0.5) {
    // Frames before this one, each trusted as far as the area around this point is the same in both.
    var sum = raw.rgb; var weight = 1.0;
    for (var k = 1; k <= i32(P.past); k++) {
      var gap = vec3f(0.0); var there = vec3f(0.0);
      for (var j = -1; j <= 1; j++) { for (var i = -1; i <= 1; i++) {
        let q = clamp(p + vec2i(i, j) * 2, vec2i(0), size - 1);
        var c: vec3f;
        if (k == 1) { c = textureLoad(past1, q, 0).rgb; } else if (k == 2) { c = textureLoad(past2, q, 0).rgb; } else { c = textureLoad(past3, q, 0).rgb; }
        gap += c - textureLoad(source, q, 0).rgb;
        if (i == 0 && j == 0) { there = c; }
      } }
      let d = length(gap / 9.0);
      let w = 1.0 - smoothstep(P.motion * 0.5, P.motion * 1.5, d);
      sum += there * w; weight += w;
    }
    textureStore(target_, p, vec4f(sum / weight, raw.a));
    return;
  }
  let here = ycc(raw.rgb);
  var y = 0.0; var c = vec2f(0.0); var wy = 0.0; var wc = 0.0;
  // What is around a point says better than the point itself what it should look like.
  var mean = vec3f(0.0);
  for (var j = -1; j <= 1; j++) { for (var i = -1; i <= 1; i++) { mean += ycc(load(p + vec2i(i, j), size).rgb); } }
  mean = mix(here, mean / 9.0, 0.7);
  let s = i32(P.step);
  for (var j = -2; j <= 2; j++) { for (var i = -2; i <= 2; i++) {
    let v = ycc(load(p + vec2i(i, j) * s, size).rgb);
    let near = exp(-f32(i * i + j * j) * 0.22);
    let dy = v.x - mean.x; let dc = v.yz - mean.yz;
    let a = near * exp(-dy * dy * P.luma - dot(dc, dc) * P.luma * 0.5);
    let b = near * exp(-dot(dc, dc) * P.color - dy * dy * P.color * 0.35);
    y += v.x * a; wy += a; c += v.yz * b; wc += b;
  } }
  textureStore(target_, p, vec4f(rgb(vec3f(select(here.x, y / wy, P.luma < 1e8), select(here.yz, c / wc, P.color < 1e8))), raw.a));
}`

// --- The grade ----------------------------------------------------------------------------------------------------

export const CURVE_SIZE = 512
export const WARP_SIZE = 12 * 4 * 3
export const GRADE = new Layout('Grade', [
  'outW', 'outH', 'frame', ['light', 9], ['lift', 3], ['gamma', 3], ['gain', 3], ['offset', 3], 'contrast', 'pivot',
  'shadows', 'highlights', 'whites', 'blacks', ['low', 3], ['mid', 3], ['high', 3], 'lowEdge', 'highEdge', 'logs',
  'zones', ['zone', 24], 'mixing', ['mixer', 9], 'keepLuma', 'mono', 'curves', 'hues', 'warping', ['warp', WARP_SIZE],
  'softLow', 'softHigh', 'saturation', 'boost', 'hue', 'blur', 'sharpen', 'detail', 'mist',
  'film', 'lut', ['lutIn', 9], ['lutOut', 9], ['lutLow', 3], ['lutHigh', 3],
  'glow', 'halation', 'vignette', 'vMid', 'vRound', 'vFeather', 'fringe', 'distort', 'weave', 'dust', 'scratches', 'flicker', 'pixelate', 'posterize',
  'grain', 'grainSize', 'grainColor', 'spill', 'spillHue', 'mix_', 'invert', 'keyed', 'show',
])

export const GRADE_SHADER = GRADE.wgsl + WORK_WGSL + HCL + MATRIX + NOISES + `
@group(0) @binding(0) var<storage, read> P: Grade;
@group(0) @binding(1) var base: texture_2d<f32>;
@group(0) @binding(2) var source: texture_2d<f32>;
@group(0) @binding(3) var key: texture_2d<f32>;
@group(0) @binding(4) var keySoft: texture_2d<f32>;
@group(0) @binding(5) var near: texture_2d<f32>;
@group(0) @binding(6) var wide: texture_2d<f32>;
@group(0) @binding(7) var glow: texture_2d<f32>;
@group(0) @binding(8) var red: texture_2d<f32>;
@group(0) @binding(9) var curves: texture_2d<f32>;
@group(0) @binding(10) var film: texture_3d<f32>;
@group(0) @binding(11) var lut: texture_3d<f32>;
@group(0) @binding(12) var<storage, read> tables: array<f32>;
@group(0) @binding(13) var smooth_: sampler;
@group(0) @binding(14) var target_: texture_storage_2d<rgba16float, write>;
const WHITE = 0.867;
fn three(p: ptr<storage, array<f32, 3>, read>) -> vec3f { return vec3f((*p)[0], (*p)[1], (*p)[2]); }
fn row(x: f32, r: i32) -> vec4f {
  let u = clamp(x, 0.0, 1.0) * ${f(CURVE_SIZE - 1)};
  let i = min(i32(u), ${CURVE_SIZE - 2});
  return mix(textureLoad(curves, vec2i(i, r), 0), textureLoad(curves, vec2i(i + 1, r), 0), u - f32(i));
}
// Past either end a curve goes on as it was going, so highlights over white are kept.
fn along(x: f32, c: i32) -> f32 {
  let v = row(x, 0)[c];
  if (x > 1.0) { return v + (x - 1.0) * clamp((v - row(0.98, 0)[c]) / 0.02, 0.0, 4.0); }
  if (x < 0.0) { return v + x; }
  return v;
}
fn table(at: u32, v: f32) -> f32 {
  let x = clamp(v, 0.0, 1.0) * ${f(TABLE - 1)};
  let i = min(u32(x), ${TABLE - 2}u);
  return mix(tables[at + i], tables[at + i + 1u], x - f32(i));
}
/** The four corners of the lattice cell's tetrahedron the color is in, as color tools do: grays stay gray. */
fn cell(t: texture_3d<f32>, at: vec3f) -> vec3f {
  let n = f32(textureDimensions(t).x) - 1.0;
  let x = clamp(at, vec3f(0.0), vec3f(1.0)) * n;
  let i = min(vec3i(x), vec3i(i32(n) - 1));
  let d = x - vec3f(i);
  let o = vec3i(1, 0, 0); let g = vec3i(0, 1, 0); let b = vec3i(0, 0, 1);
  var p: vec3i; var q: vec3i; var w: vec3f;
  if (d.r >= d.g) {
    if (d.g >= d.b) { p = o; q = o + g; w = d.rgb; } else if (d.r >= d.b) { p = o; q = o + b; w = d.rbg; } else { p = b; q = o + b; w = d.brg; }
  } else {
    if (d.r >= d.b) { p = g; q = o + g; w = d.grb; } else if (d.g >= d.b) { p = g; q = g + b; w = d.gbr; } else { p = b; q = g + b; w = d.bgr; }
  }
  return textureLoad(t, i, 0).rgb * (1.0 - w.x) + textureLoad(t, i + p, 0).rgb * (w.x - w.y) + textureLoad(t, i + q, 0).rgb * (w.y - w.z) + textureLoad(t, i + vec3i(1), 0).rgb * w.z;
}
fn around(uv: vec2f) -> vec2f {
  var p = uv;
  if (P.weave > 0.0) {
    let k = P.frame * 0.35;
    p += P.weave * 0.004 * vec2f(clump(vec2f(k, 3.0), 1.0) + 0.4 * clump(vec2f(P.frame, 9.0), 2.0), 1.3 * clump(vec2f(k * 1.3, 5.0), 3.0) + 0.5 * clump(vec2f(P.frame, 19.0), 4.0));
  }
  if (P.pixelate > 0.0) {
    let cells = vec2f(P.outW / P.outH, 1.0) * mix(270.0, 12.0, sqrt(P.pixelate));
    p = (floor(p * cells) + 0.5) / cells;
  }
  if (P.distort != 0.0) {
    let d = (p - 0.5) * vec2f(P.outW / P.outH, 1.0);
    let r2 = dot(d, d);
    p = 0.5 + (p - 0.5) * (1.0 + P.distort * 0.35 * r2) / (1.0 + max(P.distort, 0.0) * 0.35 * 0.25);
  }
  return p;
}
${HEAD}
  let size = vec2f(P.outW, P.outH);
  if (any(vec2f(id.xy) >= size)) { return; }
  let uv = (vec2f(id.xy) + 0.5) / size;
  let first = textureLoad(base, id.xy, 0);
  let q = around(uv);
  let moved = P.weave > 0.0 || P.pixelate > 0.0 || P.distort != 0.0 || P.fringe != 0.0;
  var s = textureLoad(source, id.xy, 0);
  if (moved) {
    s = textureSampleLevel(source, smooth_, q, 0.0);
    if (P.fringe != 0.0) {
      let d = (q - 0.5) * P.fringe * 0.012;
      s.r = textureSampleLevel(source, smooth_, q + d, 0.0).r;
      s.b = textureSampleLevel(source, smooth_, q - d, 0.0).b;
    }
  }
  var c = s.rgb;

  if (P.blur > 0.0) { c = mix(c, textureSampleLevel(near, smooth_, q, 0.0).rgb, min(P.blur * 12.0, 1.0)); }
  else if (P.sharpen > 0.0) {
    let d = dot(c - textureSampleLevel(near, smooth_, q, 0.0).rgb, LUMA);
    c += 1.6 * P.sharpen * 0.09 * tanh(d / 0.09);
  }
  if (P.detail != 0.0 || P.mist > 0.0) {
    let w = textureSampleLevel(wide, smooth_, q, 0.0).rgb;
    let d = dot(c - w, LUMA);
    c += P.detail * 0.7 * 0.16 * tanh(d / 0.16) * (1.0 - smoothstep(0.75, 0.95, dot(c, LUMA)));
    if (P.mist > 0.0) { c = mix(c, max(c, w), P.mist * 0.75) + P.mist * 0.035 * w; }
  }

  // Light: exposure, white balance, and what bright areas spread around them.
  var light = by(&P.light, from_work(c));
  if (P.halation > 0.0) { light += textureSampleLevel(red, smooth_, q, 0.0).rgb * vec3f(1.0, 0.22, 0.045) * P.halation * 0.55; }
  if (P.glow > 0.0) { light += textureSampleLevel(glow, smooth_, q, 0.0).rgb * P.glow * 0.45; }
  if (P.zones > 0.5) {
    let stop = log2(max(dot(light, vec3f(0.2627, 0.678, 0.0593)), 1e-5) / 0.18);
    var centers = array<f32, 6>(-5.6, -3.6, -1.7, 0.7, 2.6, 4.4);
    var i = 0u;
    for (var k = 0u; k < 5u; k++) { if (stop >= centers[k]) { i = k; } }
    let j = min(i + 1u, 5u);
    let t = smoothstep(centers[i], centers[j], stop);
    let v = mix(vec4f(P.zone[i * 4u], P.zone[i * 4u + 1u], P.zone[i * 4u + 2u], P.zone[i * 4u + 3u]), vec4f(P.zone[j * 4u], P.zone[j * 4u + 1u], P.zone[j * 4u + 2u], P.zone[j * 4u + 3u]), t);
    let push = vec3f(v.y * 0.6666667, -v.y / 3.0 + v.z * 0.5773503, -v.y / 3.0 - v.z * 0.5773503);
    light *= exp2(v.x + push - dot(push, LUMA));
    light = mix(vec3f(dot(light, vec3f(0.2627, 0.678, 0.0593))), light, max(1.0 + v.w, 0.0));
  }
  if (P.mixing > 0.5) {
    let m = by(&P.mixer, light);
    light = m * select(1.0, clamp(dot(light, vec3f(0.2627, 0.678, 0.0593)) / max(dot(m, vec3f(0.2627, 0.678, 0.0593)), 1e-5), 0.0, 8.0), P.keepLuma > 0.5);
  }
  c = to_work(light);

  // Lift moves black and leaves white, gain moves white and leaves black, gamma moves what is between.
  c += three(&P.offset) * 0.25;
  var x = c / WHITE;
  x = x * (1.0 + three(&P.gain) * 0.5) + three(&P.lift) * 0.3 * (1.0 - x);
  x = select(pow(max(x, vec3f(0.0)), exp2(-three(&P.gamma))), x, x <= vec3f(0.0));
  c = x * WHITE;
  c = P.pivot + (c - P.pivot) * P.contrast;
  let y0 = dot(c, LUMA);
  if (P.shadows != 0.0) { c += P.shadows * 0.16 * (1.0 - smoothstep(0.08, 0.52, y0)) * smoothstep(-0.02, 0.12, y0); }
  if (P.highlights != 0.0) { c += P.highlights * 0.17 * smoothstep(0.45, 0.9, y0); }
  if (P.blacks != 0.0) { c += P.blacks * 0.11 * (1.0 - smoothstep(0.0, 0.3, y0)); }
  if (P.whites != 0.0) { c += P.whites * 0.13 * smoothstep(0.62, 0.95, y0); }
  if (P.logs > 0.5) {
    let l = dot(c, LUMA);
    let low = 1.0 - smoothstep(P.lowEdge - 0.13, P.lowEdge + 0.13, l);
    let high = smoothstep(P.highEdge - 0.13, P.highEdge + 0.13, l);
    c += low * three(&P.low) * 0.3 + high * three(&P.high) * 0.3 + max(1.0 - low - high, 0.0) * three(&P.mid) * 0.3;
  }
  if (P.curves > 0.5) {
    c = vec3f(along(c.r, 3), along(c.g, 3), along(c.b, 3));
    c = vec3f(along(c.r, 0), along(c.g, 1), along(c.b, 2));
  }
  if (P.softHigh > 0.0) {
    let k = WHITE * (1.0 - 0.6 * P.softHigh); let r = WHITE - k;
    c = select(c, k + r * tanh((c - k) / r), c > vec3f(k));
  }
  if (P.softLow > 0.0) {
    let k = 0.42 * P.softLow; let r = 0.6 * k;
    c = select(c, k - r * tanh((k - c) / r), c < vec3f(k));
  }

  if (P.hues > 0.5 || P.warping > 0.5 || P.saturation != 1.0 || P.boost != 0.0 || P.hue != 0.0 || P.spill > 0.0 || P.mono > 0.5) {
    var v = hcl(c);
    if (P.hues > 0.5) {
      let a = row(v.x / 360.0, 1); let b = row(clamp(v.z, 0.0, 1.0), 2); let d = row(clamp(v.y, 0.0, 1.0), 2);
      let sure = smoothstep(0.0, 0.05, v.y);
      let from_ = v.z;
      v.x += (a.r - 0.5) * 120.0;
      v.y *= max(mix(1.0, a.g * 2.0, sure), 0.0) * b.r * 2.0 * d.g * 2.0;
      v.z += ((a.b - 0.5) * 0.5 * sure + (d.b - 0.5) * 0.5) * smoothstep(0.0, 0.25, from_);
    }
    if (P.warping > 0.5) {
      let h = fract(v.x / 360.0) * 12.0; let r = clamp(v.y, 0.0, 1.0) * 4.0;
      let h0 = u32(h) % 12u; let h1 = (h0 + 1u) % 12u; let r0 = u32(min(r, 3.999)); let ht = fract(h); let rt = min(r - f32(r0), 1.0);
      var sum = vec3f(0.0);
      for (var k = 0u; k < 4u; k++) {
        let hh = select(h0, h1, (k & 1u) == 1u); let rr = r0 + (k >> 1u);
        let w = select(1.0 - ht, ht, (k & 1u) == 1u) * select(1.0 - rt, rt, (k >> 1u) == 1u);
        if (rr > 0u) { let o = ((rr - 1u) * 12u + hh) * 3u; sum += w * vec3f(P.warp[o], P.warp[o + 1u], P.warp[o + 2u]); }
      }
      v.x += sum.x; v.y *= max(1.0 + sum.y, 0.0); v.z += sum.z * 0.3 * smoothstep(0.0, 0.25, v.z);
    }
    if (P.spill > 0.0) {
      let away = abs(fract((v.x - P.spillHue) / 360.0 + 0.5) - 0.5) * 360.0;
      v.y *= 1.0 - P.spill * (1.0 - smoothstep(35.0, 75.0, away));
    }
    v.x += P.hue;
    v.y *= max(1.0 + P.boost * (1.0 - smoothstep(0.1, 0.75, v.y)), 0.0) * P.saturation;
    if (P.mono > 0.5) { v.y = 0.0; }
    c = unhcl(v);
  }

  if (P.film > 0.0) { c = mix(c, cell(film, c), P.film); }
  if (P.lut > 0.0) {
    let l = by(&P.lutIn, from_work(c));
    let u = (to_work(l) - ${f(TABLE_LOW)}) / ${f(TABLE_HIGH - TABLE_LOW)};
    let low = three(&P.lutLow);
    let into = (vec3f(table(0u, u.r), table(0u, u.g), table(0u, u.b)) - low) / (three(&P.lutHigh) - low);
    let o = cell(lut, into);
    let back = from_work(vec3f(table(${TABLE}u, o.r), table(${TABLE}u, o.g), table(${TABLE}u, o.b)));
    c = mix(c, to_work(by(&P.lutOut, back)), P.lut);
  }

  // What is on the finished picture.
  if (P.vignette != 0.0 || P.flicker > 0.0) {
    let ratio = mix(vec2f(1.0), size / min(size.x, size.y), clamp(1.0 - max(P.vRound, 0.0), 0.0, 1.0));
    let e = abs((uv - 0.5) * 2.0 * size / min(size.x, size.y)) / ratio;
    let power = mix(2.0, 8.0, max(-P.vRound, 0.0));
    let d = pow(pow(e.x, power) + pow(e.y, power), 1.0 / power) / pow(2.0, 1.0 / power);
    let start = mix(0.1, 1.0, P.vMid);
    let v = smoothstep(start - P.vFeather * 0.6, start + P.vFeather * 0.6 + 0.01, d);
    c = to_work(from_work(c) * exp2(P.vignette * 2.6 * v + P.flicker * 0.5 * (clump(vec2f(P.frame, 1.0), 7.0) + 0.6 * clump(vec2f(P.frame * 0.31, 2.0), 8.0))));
  }
  let tall = uv * vec2f(size.x / size.y, 1.0);
  if (P.scratches > 0.0) {
    for (var k = 0u; k < 4u; k++) {
      let life = floor(P.frame / (6.0 + f32(k) * 5.0));
      if (hash(vec2f(life, f32(k)), 11.0) > P.scratches * 0.8) { continue; }
      let at = hash(vec2f(life, f32(k)), 12.0) * size.x / size.y + 0.004 * clump(vec2f(tall.y * 6.0, P.frame * 0.2), 13.0);
      let w = 1.0 - smoothstep(0.0003, 0.0014, abs(tall.x - at));
      c += w * 0.22 * (0.5 + clump(vec2f(tall.y * 40.0, life), 14.0)) * select(-1.0, 1.0, hash(vec2f(life, f32(k)), 15.0) > 0.35);
    }
  }
  if (P.dust > 0.0) {
    for (var k = 0u; k < 10u; k++) {
      if (hash(vec2f(P.frame, f32(k)), 21.0) > P.dust * 0.55) { continue; }
      let at = vec2f(hash(vec2f(P.frame, f32(k)), 22.0) * size.x / size.y, hash(vec2f(P.frame, f32(k)), 23.0));
      let r = 0.001 + 0.005 * pow(hash(vec2f(P.frame, f32(k)), 24.0), 4.0);
      let d = tall - at;
      let shape = length(d + 0.6 * r * vec2f(clump(d / r * 1.4, 25.0 + f32(k)), clump(d / r * 1.4, 45.0 + f32(k))) * 2.0);
      c = mix(c, vec3f(select(0.03, 0.9, hash(vec2f(P.frame, f32(k)), 26.0) > 0.4)), (1.0 - smoothstep(r * 0.7, r * 1.1, shape)) * 0.85);
    }
  }
  if (P.grain > 0.0) {
    let g = tall * 1080.0 / P.grainSize;
    let fine = min(1.0, pow(P.grainSize * P.outH / 1080.0, 0.7));
    let n = clump(g, P.frame * 3.0 + 31.0) + 0.5 * clump(g * 0.47, P.frame * 3.0 + 32.0);
    let tint = vec3f(n, clump(g + 71.0, P.frame * 3.0 + 33.0) + 0.5 * clump(g * 0.47 + 9.0, P.frame * 3.0 + 34.0), clump(g + 133.0, P.frame * 3.0 + 35.0) + 0.5 * clump(g * 0.47 + 5.0, P.frame * 3.0 + 36.0));
    let l = clamp(dot(c, LUMA) / WHITE, 0.0, 1.0);
    c += mix(vec3f(n), tint, P.grainColor) * P.grain * 0.3 * fine * (0.12 + 2.6 * l * (1.0 - l)) * smoothstep(0.0, 0.12, l);
  }
  if (P.posterize > 0.0) { let n = mix(24.0, 3.0, P.posterize); c = (floor(c / WHITE * n) + 0.5) / n * WHITE; }

  var k = 1.0;
  if (P.keyed > 0.5) {
    k = textureSampleLevel(keySoft, smooth_, uv, 0.0).r * textureLoad(key, id.xy, 0).g;
    if (P.invert > 0.5) { k = 1.0 - k; }
  }
  if (P.show > 0.5) { c = select(vec3f(0.36), c, k > 0.02); c = mix(vec3f(0.33), c, k); textureStore(target_, id.xy, vec4f(c, 1.0)); return; }
  k *= P.mix_;
  let o = mix(first.rgb, c, k);
  textureStore(target_, id.xy, vec4f(select(first.rgb, clamp(o, vec3f(-0.2), vec3f(1.6)), o == o), k));
}`

/** Two pictures into one: a mixer's inputs, or a layer over what is under it. Alpha is coverage in both. */
export const BLEND = new Layout('Blend', ['mode', 'amount', 'opaque'])
const MODES = `
fn sat_of(c: vec3f) -> f32 { return max(c.r, max(c.g, c.b)) - min(c.r, min(c.g, c.b)); }
fn lit(c: vec3f, y: f32) -> vec3f {
  let o = c + (y - dot(c, vec3f(0.3, 0.59, 0.11)));
  let l = dot(o, vec3f(0.3, 0.59, 0.11)); let n = min(o.r, min(o.g, o.b)); let x = max(o.r, max(o.g, o.b));
  var v = o;
  if (n < 0.0) { v = l + (v - l) * l / max(l - n, 1e-5); }
  if (x > 1.0) { v = l + (v - l) * (1.0 - l) / max(x - l, 1e-5); }
  return v;
}
fn blend(a: vec3f, b: vec3f, mode: f32) -> vec3f {
  switch (i32(mode)) {
    case 1 { return a * b; }
    case 2 { return 1.0 - (1.0 - a) * (1.0 - b); }
    case 3 { return select(1.0 - 2.0 * (1.0 - a) * (1.0 - b), 2.0 * a * b, a < vec3f(0.5)); }
    case 4 { return select(a + (2.0 * b - 1.0) * (sqrt(a) - a), a - (1.0 - 2.0 * b) * a * (1.0 - a), b < vec3f(0.5)); }
    case 5 { return min(a + b, vec3f(1.0)); }
    case 6 { return max(a - b, vec3f(0.0)); }
    case 7 { return abs(a - b); }
    case 8 { return min(a, b); }
    case 9 { return max(a, b); }
    case 10 { return lit(b, dot(a, vec3f(0.3, 0.59, 0.11))); }
    case 11 { return lit(a, dot(b, vec3f(0.3, 0.59, 0.11))); }
    default { return b; }
  }
}
`
export const BLEND_SHADER = BLEND.wgsl + DISPLAY + MODES + `
@group(0) @binding(0) var<storage, read> P: Blend;
@group(0) @binding(1) var under: texture_2d<f32>;
@group(0) @binding(2) var over: texture_2d<f32>;
@group(0) @binding(3) var target_: texture_storage_2d<rgba16float, write>;
${HEAD}
  if (any(id.xy >= textureDimensions(target_))) { return; }
  let a = textureLoad(under, id.xy, 0);
  let b = textureLoad(over, id.xy, 0);
  let k = b.a * P.amount;
  var c = b.rgb;
  if (P.mode > 0.5) { c = mix(c, unshown(blend(shown(a.rgb), shown(b.rgb), P.mode)), a.a); }
  let alpha = k + a.a * (1.0 - k);
  let o = select(mix(a.rgb, c, k / max(alpha, 1e-4)), a.rgb, k <= 0.0);
  textureStore(target_, id.xy, vec4f(o, select(alpha, 1.0, P.opaque > 0.5)));
}`
/** Nodes side by side: each counts as far as it selected something, and where none did, all alike. */
export const PARALLEL_SHADER = `
@group(0) @binding(0) var<uniform> n: vec4f;       // which this is, how many there are, last
@group(0) @binding(1) var sum: texture_2d<f32>;
@group(0) @binding(2) var one: texture_2d<f32>;
@group(0) @binding(3) var target_: texture_storage_2d<rgba16float, write>;
${HEAD}
  if (any(id.xy >= textureDimensions(target_))) { return; }
  let b = textureLoad(one, id.xy, 0);
  let w = max(b.a, 0.0001);
  var s = vec4f(b.rgb * w, w);
  if (n.x > 0.5) { s += textureLoad(sum, id.xy, 0); }
  if (n.z > 0.5) { s = vec4f(s.rgb / s.a, 1.0); }
  textureStore(target_, id.xy, s);
}`

// --- Onto the frame -----------------------------------------------------------------------------------------------

export const LAY = new Layout('Lay', ['outW', 'outH', ['matrix', 6], 'cropL', 'cropT', 'cropR', 'cropB', 'cropSoft', 'opacity', 'cut', 'cutSoft', 'cutShrink', 'aspect', 'fine'])
export const LAY_SHADER = LAY.wgsl + `
@group(0) @binding(0) var<storage, read> P: Lay;
@group(0) @binding(1) var source: texture_2d<f32>;
@group(0) @binding(2) var cutout: texture_2d<f32>;
@group(0) @binding(3) var smooth_: sampler;
@group(0) @binding(4) var target_: texture_storage_2d<rgba16float, write>;
fn weights(t: f32) -> vec4f { return vec4f(((-0.5 * t + 1.0) * t - 0.5) * t, (1.5 * t - 2.5) * t * t + 1.0, ((-1.5 * t + 2.0) * t + 0.5) * t, (0.5 * t - 0.5) * t * t); }
fn sharp(uv: vec2f) -> vec4f {
  let size = vec2f(textureDimensions(source));
  let p = uv * size - 0.5; let i = vec2i(floor(p)); let x = weights(fract(p.x)); let y = weights(fract(p.y));
  var c = vec4f(0.0);
  for (var j = 0; j < 4; j++) { for (var k = 0; k < 4; k++) {
    c += textureLoad(source, clamp(i + vec2i(k - 1, j - 1), vec2i(0), vec2i(size) - 1), 0) * x[k] * y[j];
  } }
  return c;
}
${HEAD}
  let size = vec2f(P.outW, P.outH);
  if (any(vec2f(id.xy) >= size)) { return; }
  let p = (vec2f(id.xy) + 0.5) / size;
  let uv = vec2f(P.matrix[0] * p.x + P.matrix[1] * p.y + P.matrix[2], P.matrix[3] * p.x + P.matrix[4] * p.y + P.matrix[5]);
  // Coverage, with its edge spread over one pixel of the frame.
  let per = vec2f(length(vec2f(P.matrix[0] / size.x, P.matrix[1] / size.y)), length(vec2f(P.matrix[3] / size.x, P.matrix[4] / size.y)));
  let soft = max(vec2f(P.cropSoft / P.aspect, P.cropSoft), per);
  let low = (uv - vec2f(P.cropL, P.cropT)) / soft + select(vec2f(0.5), vec2f(0.0), P.cropSoft > 0.0);
  let high = (vec2f(1.0 - P.cropR, 1.0 - P.cropB) - uv) / soft + select(vec2f(0.5), vec2f(0.0), P.cropSoft > 0.0);
  let c4 = clamp(vec4f(low, high), vec4f(0.0), vec4f(1.0));
  let cover = c4.x * c4.y * c4.z * c4.w;
  if (cover <= 0.0) { textureStore(target_, id.xy, vec4f(0.0)); return; }
  var c: vec4f;
  if (P.fine > 0.5) { c = sharp(uv); } else { c = textureSampleLevel(source, smooth_, uv, 0.0); }
  var a = clamp(c.a, 0.0, 1.0) * cover * P.opacity;
  if (P.cut > 0.5) {
    var m = 0.0;
    if (P.cutSoft > 0.0) {
      var w = 0.0;
      for (var j = -2; j <= 2; j++) { for (var i = -2; i <= 2; i++) {
        let k = exp(-f32(i * i + j * j) * 0.35);
        m += k * textureSampleLevel(cutout, smooth_, uv + vec2f(f32(i) / P.aspect, f32(j)) * P.cutSoft * 0.006, 0.0).r; w += k;
      } }
      m /= w;
    } else { m = textureSampleLevel(cutout, smooth_, uv, 0.0).r; }
    m = smoothstep(0.08 + P.cutShrink * 0.45, 0.92 + P.cutShrink * 0.07, m);
    a *= select(m, 1.0 - m, P.cut > 1.5);
  }
  textureStore(target_, id.xy, vec4f(c.rgb, a));
}`

export const PASSAGE = new Layout('Passage', ['kind', 't', 'angle', 'soft', 'outW', 'outH', 'seed'])
/** From one picture to the next. `a` is the one going, `b` the one coming, and `t` runs from 0 to 1. */
export const PASSAGE_SHADER = PASSAGE.wgsl + WORK_WGSL + NOISES + `
@group(0) @binding(0) var<storage, read> P: Passage;
@group(0) @binding(1) var from_: texture_2d<f32>;
@group(0) @binding(2) var to_: texture_2d<f32>;
@group(0) @binding(3) var smooth_: sampler;
@group(0) @binding(4) var target_: texture_storage_2d<rgba16float, write>;
const PI = 3.14159265;
fn a(uv: vec2f) -> vec4f { return textureSampleLevel(from_, smooth_, uv, 0.0); }
fn b(uv: vec2f) -> vec4f { return textureSampleLevel(to_, smooth_, uv, 0.0); }
fn off(c: vec4f, uv: vec2f) -> vec4f { return select(c, vec4f(c.rgb, 0.0), any(uv < vec2f(0.0)) || any(uv > vec2f(1.0))); }
fn over(x: vec4f, y: vec4f, k: f32) -> vec4f {
  let w = vec2f(x.a * (1.0 - k), y.a * k); let s = w.x + w.y;
  return vec4f(select(y.rgb, (x.rgb * w.x + y.rgb * w.y) / max(s, 1e-5), s > 1e-5), s);
}
fn ease(t: f32) -> f32 { return t * t * t * (t * (t * 6.0 - 15.0) + 10.0); }
fn mirror(uv: vec2f) -> vec2f { return 1.0 - abs(fract(uv * 0.5) * 2.0 - 1.0); }
${HEAD}
  let size = vec2f(P.outW, P.outH);
  if (any(vec2f(id.xy) >= size)) { return; }
  let uv = (vec2f(id.xy) + 0.5) / size;
  let ratio = vec2f(size.x / size.y, 1.0);
  let d = (uv - 0.5) * ratio;
  let t = clamp(P.t, 0.0, 1.0);
  let e = ease(t);
  let turn = radians(P.angle);
  let way = vec2f(cos(turn), sin(turn));
  let A = a(uv); let B = b(uv);
  let soft = max(P.soft, 0.003);
  var o = B;
  switch (i32(P.kind)) {
    case 0 { o = over(A, B, t); }
    case 1 { let m = over(vec4f(from_work(A.rgb), A.a), vec4f(from_work(B.rgb), B.a), t); o = vec4f(to_work(m.rgb), m.a); }
    case 2 { o = select(vec4f(B.rgb * smoothstep(0.5, 1.0, t), 1.0), vec4f(A.rgb * (1.0 - smoothstep(0.0, 0.5, t)), 1.0), t < 0.5); }
    case 3 { o = select(vec4f(mix(vec3f(0.867), B.rgb, smoothstep(0.5, 1.0, t)), 1.0), vec4f(mix(A.rgb, vec3f(0.867), smoothstep(0.0, 0.5, t)), 1.0), t < 0.5); }
    case 4 {
      let r = sin(t * PI) * 0.05;
      var x = vec4f(0.0); var y = vec4f(0.0);
      for (var i = 0; i < 40; i++) {
        let k = f32(i) + 0.5; let q = uv + sqrt(k / 40.0) * r * vec2f(cos(k * 2.399963), sin(k * 2.399963)) / ratio;
        x += a(q) / 40.0; y += b(q) / 40.0;
      }
      o = over(x, y, smoothstep(0.3, 0.7, t));
    }
    case 5 { let l = dot(mix(A.rgb, B.rgb, 0.5), vec3f(0.26, 0.64, 0.1)); let g = 0.12 + soft * 0.4; o = over(A, B, smoothstep(l - g, l + g, t * (0.95 + 2.0 * g) - g)); }
    case 6 { let far = (abs(way.x) + abs(way.y)) * 0.5; let p = dot(uv - 0.5, way) / far * 0.5 + 0.5; o = over(A, B, 1.0 - smoothstep(-soft, 0.0, p - t * (1.0 + soft))); }
    case 7 { let q = uv + way * (1.0 - e); let y = off(b(q), q); let shade = 0.25 * (1.0 - e); o = over(vec4f(A.rgb * (1.0 - shade * (1.0 - y.a)), A.a), y, y.a); }
    case 8 { let q = uv + way * (1.0 - e); let p = uv - way * e; let y = off(b(q), q); o = over(off(a(p), p), y, y.a); }
    case 9 {
      let speed = sin(t * PI); var c = vec4f(0.0);
      for (var i = 0; i < 24; i++) { let k = (f32(i) + hash(vec2f(id.xy), 5.0)) / 24.0 - 0.5; let q = mirror(uv - way * (e * 2.0 + k * speed * 0.35)); c += select(a(q), b(q), t > 0.5) / 24.0; }
      o = c;
    }
    case 10 {
      var c = vec4f(0.0); let speed = sin(t * PI);
      for (var i = 0; i < 20; i++) {
        let k = (f32(i) + hash(vec2f(id.xy), 6.0)) / 20.0 - 0.5; let z = select(mix(1.0, 3.2, e * 2.0), mix(0.3, 1.0, e * 2.0 - 1.0), t > 0.5) * (1.0 + k * speed * 0.35);
        let q = mirror(0.5 + (uv - 0.5) / z); c += over(a(q), b(q), smoothstep(0.42, 0.58, t)) / 20.0;
      }
      o = c;
    }
    case 11 {
      var c = vec4f(0.0); let speed = sin(t * PI); let sense = select(1.0, -1.0, abs(P.angle) > 90.0);
      for (var i = 0; i < 20; i++) {
        let k = (f32(i) + hash(vec2f(id.xy), 6.0)) / 20.0 - 0.5; let r = sense * (select(e, e - 1.0, t > 0.5) * PI + k * speed * 0.5);
        let q = mirror(0.5 + vec2f(d.x * cos(r) - d.y * sin(r), d.x * sin(r) + d.y * cos(r)) / ratio); c += select(a(q), b(q), t > 0.5) / 20.0;
      }
      o = c;
    }
    case 12 { let far = length(ratio) * 0.5; o = over(A, B, 1.0 - smoothstep(-soft * 0.5, 0.0, length(d) - t * (far + soft * 0.5))); }
    case 13 { let p = fract(atan2(d.x, -d.y) / (2.0 * PI) + 1.0); o = over(A, B, 1.0 - smoothstep(-soft * 0.3, 0.0, p - t * (1.0 + soft * 0.3))); }
    case 14 { let p = fract((dot(uv - 0.5, way) + 0.5) * 9.0); o = over(A, B, 1.0 - smoothstep(-soft, 0.0, p - t * (1.0 + soft))); }
    case 15 { let p = hash(floor(uv * ratio * 9.0), P.seed); o = over(A, B, smoothstep(0.0, 0.12 + soft * 0.4, t * (1.12 + soft * 0.4) - p)); }
    case 16 {
      // The film stops in the gate: brown spreads from the frame's weakest places, then only the lamp is left.
      let n = clump(d * 3.0, P.seed) + 0.5 * clump(d * 7.0, P.seed + 1.0) + 0.25 * clump(d * 17.0, P.seed + 2.0) - length(d) * 0.35 + 0.45;
      let g = t * 1.9 - 0.35;
      let hole = smoothstep(0.0, 0.05, g - n - 0.2); let edge = smoothstep(-0.32, 0.12, g - n);
      let brown = mix(A.rgb, to_work(vec3f(1.6, 0.42, 0.06) * from_work(A.rgb) * 1.8 + vec3f(0.35, 0.06, 0.0) * edge), edge);
      o = vec4f(mix(brown, mix(to_work(vec3f(2.6, 1.7, 0.75)), B.rgb, smoothstep(0.35, 0.85, t)), hole), max(A.a, B.a));
    }
    case 17 {
      let p = t * 2.2 - 0.6; let q = dot(uv - 0.5, way) + 0.5;
      let wave = exp(-pow((q - p + 0.35 * clump(d * 1.6 + P.seed, 3.0)) * 2.4, 2.0)) * 1.5 + exp(-pow((q - p * 0.8 - 0.1) * 5.0, 2.0)) * 0.8;
      let m = over(A, B, smoothstep(0.32, 0.68, t));
      o = vec4f(to_work(from_work(m.rgb) + sin(t * PI) * wave * vec3f(1.5, 0.42, 0.08)), m.a);
    }
    case 18 {
      let v = e * 3.0; let q = vec2f(uv.x + 0.004 * clump(vec2f(P.t * 60.0, 1.0), 4.0), fract(uv.y + v));
      let bar = smoothstep(0.46, 0.49, abs(q.y - 0.5)); let smear = sin(t * PI) * 0.09; var c = vec4f(0.0);
      for (var i = 0; i < 12; i++) { let w = vec2f(q.x, fract(q.y + (f32(i) / 12.0 - 0.5) * smear)); c += select(a(w), b(w), floor(uv.y + v) + 0.5 > 1.5) / 12.0; }
      o = vec4f(c.rgb * (1.0 - bar * step(0.001, sin(t * PI) - 0.02)), max(c.a, bar));
    }
    default {
      let step_ = floor(t * 14.0); let line = floor(uv.y * mix(9.0, 40.0, hash(vec2f(step_, 0.0), 2.0)));
      let k = sin(t * PI); let shift = (hash(vec2f(line, step_), 3.0) - 0.5) * k * 0.28 * step(0.45, hash(vec2f(line, step_), 4.0)); let g = k * 0.014;
      let pick = hash(vec2f(line, step_), 6.0) < smoothstep(0.2, 0.8, t);
      let q = vec2f(uv.x + shift, uv.y);
      let r = select(a(mirror(q + vec2f(g, 0.0))), b(mirror(q + vec2f(g, 0.0))), pick); let m = select(a(mirror(q)), b(mirror(q)), pick); let l = select(a(mirror(q - vec2f(g, 0.0))), b(mirror(q - vec2f(g, 0.0))), pick);
      o = vec4f(r.r, m.g, l.b, m.a);
    }
  }
  textureStore(target_, id.xy, o);
}`

// --- Out ----------------------------------------------------------------------------------------------------------

/** 0: sRGB curve, 1: gamma 2.2, 2: gamma 2.4, 3: Display P3. */
export const FINISHING = new Layout('Finishing', ['out', 'dither', 'frame', 'clear'])
export const FINISHING_SHADER = FINISHING.wgsl + DISPLAY + NOISES + `
@group(0) @binding(0) var<storage, read> P: Finishing;
@group(0) @binding(1) var source: texture_2d<f32>;
@group(0) @binding(2) var target_: texture_storage_2d<rgba16float, write>;
const TO_P3 = ${m3(REC2020_P3)};
${HEAD}
  if (any(id.xy >= textureDimensions(target_))) { return; }
  let s = textureLoad(source, id.xy, 0);
  let light = from_work(s.rgb);
  var c = tone(inside(select(TO_709 * light, TO_P3 * light, P.out > 2.5)));
  if (P.out > 0.5 && P.out < 2.5) { c = pow(c, vec3f(1.0 / select(2.4, 2.2, P.out < 1.5))); } else { c = encode(c); }
  c *= clamp(s.a, 0.0, 1.0);
  if (P.dither > 0.0) { c += (hash(vec2f(id.xy), P.frame + 3.0) + hash(vec2f(id.xy), P.frame + 97.0) - 1.0) / P.dither; }
  textureStore(target_, id.xy, vec4f(clamp(c, vec3f(0.0), vec3f(1.0)), select(1.0, s.a, P.clear > 0.5)));
}`

/** The film engine takes scene light and gives back a finished Display P3 picture. */
export const TO_LIGHT_SHADER = WORK_WGSL + `
@group(0) @binding(0) var source: texture_2d<f32>;
@group(0) @binding(1) var target_: texture_storage_2d<rgba16float, write>;
${HEAD}
  if (any(id.xy >= textureDimensions(target_))) { return; }
  textureStore(target_, id.xy, vec4f(max(from_work(textureLoad(source, id.xy, 0).rgb), vec3f(0.0)), 1.0));
}`
export const FROM_P3_SHADER = DISPLAY + `
struct Seen { light: vec3f, amount: f32, black: f32, mono: f32 }
@group(0) @binding(0) var<uniform> u: Seen;
@group(0) @binding(1) var source: texture_2d<f32>;
@group(0) @binding(2) var before: texture_2d<f32>;
@group(0) @binding(3) var target_: texture_storage_2d<rgba16float, write>;
const P3_TO_709 = ${m3(P3_SRGB)};
${HEAD}
  if (any(id.xy >= textureDimensions(target_))) { return; }
  let a = textureLoad(before, id.xy, 0);
  let light = max((textureLoad(source, id.xy, 0).rgb * u.light - u.black) / (1.0 - u.black), vec3f(0.0));
  let c = to_work(FROM_709 * untone(min(inside(P3_TO_709 * light), vec3f(1.0))));
  textureStore(target_, id.xy, vec4f(mix(a.rgb, c, u.amount), a.a));
}`
/** A lattice laid out flat (see lut.ts) into a cube the grade can look up. */
export const CUBE_SHADER = `
@group(0) @binding(0) var source: texture_2d<f32>;
@group(0) @binding(1) var target_: texture_storage_3d<rgba16float, write>;
@compute @workgroup_size(4, 4, 4) fn main(@builtin(global_invocation_id) id: vec3u) {
  let n = textureDimensions(target_).x;
  if (any(id >= vec3u(n))) { return; }
  let across = u32(ceil(sqrt(f32(n)) - 0.0001));
  textureStore(target_, id, textureLoad(source, vec2u((id.z % across) * n + id.x, (id.z / across) * n + id.y), 0));
}`

// --- What is on screen --------------------------------------------------------------------------------------------

export const SCREEN = new Layout('Screen', ['x', 'y', 'w', 'h', 'canvasW', 'canvasH', 'split', 'splitWay', 'nearest', 'warn', 'clear'])
export const SCREEN_SHADER = SCREEN.wgsl + `
struct Out { @builtin(position) at: vec4f, @location(0) uv: vec2f }
@group(0) @binding(0) var<storage, read> P: Screen;
@group(0) @binding(1) var picture: texture_2d<f32>;
@group(0) @binding(2) var other: texture_2d<f32>;
@group(0) @binding(3) var smooth_: sampler;
@vertex fn corner(@builtin(vertex_index) i: u32) -> Out {
  let q = vec2f(f32(i & 1u), f32(i >> 1u));
  let p = (vec2f(P.x, P.y) + q * vec2f(P.w, P.h)) / vec2f(P.canvasW, P.canvasH);
  return Out(vec4f(p.x * 2.0 - 1.0, 1.0 - p.y * 2.0, 0.0, 1.0), q);
}
fn take(t: texture_2d<f32>, uv: vec2f) -> vec4f {
  if (P.nearest > 0.5) { return textureLoad(t, vec2i(uv * vec2f(textureDimensions(t))), 0); }
  return textureSampleLevel(t, smooth_, uv, 0.0);
}
@fragment fn paint(v: Out) -> @location(0) vec4f {
  var c = take(picture, v.uv);
  let along = select(v.uv.x, v.uv.y, P.splitWay > 0.5);
  if (P.split >= 0.0) {
    if (along < P.split) { c = take(other, v.uv); }
    let edge = fwidth(along);
    if (abs(along - P.split) < edge) { c = vec4f(0.85, 0.85, 0.85, 1.0); }
  }
  if (P.clear > 0.5) {
    let q = vec2u(v.at.xy / 8.0);
    c = vec4f(c.rgb + select(0.16, 0.24, ((q.x + q.y) & 1u) == 1u) * (1.0 - c.a), 1.0);
  }
  if (P.warn > 0.5) {
    if (any(c.rgb >= vec3f(0.998))) { c = vec4f(0.93, 0.2, 0.16, 1.0); } else if (all(c.rgb <= vec3f(0.003))) { c = vec4f(0.2, 0.4, 0.95, 1.0); }
  }
  return vec4f(c.rgb, 1.0);
}`

export const SCOPE_W = 512
export const SCOPE_H = 256
/** Counts for every scope at once: columns by level for red, green, blue and brightness, then the vectorscope. */
export const SCOPE_SHADER = `
@group(0) @binding(0) var source: texture_2d<f32>;
@group(0) @binding(1) var<storage, read_write> bins: array<atomic<u32>>;
${HEAD}
  let size = textureDimensions(source);
  let step = max(1u, size.y / 540u);
  let p = id.xy * step;
  if (any(p >= size)) { return; }
  let c = clamp(textureLoad(source, p, 0).rgb, vec3f(0.0), vec3f(1.0));
  let y = dot(c, vec3f(0.2126, 0.7152, 0.0722));
  let x = p.x * ${SCOPE_W}u / size.x;
  let v = vec4u(vec4f(c, y) * ${f(SCOPE_H - 1)} + 0.5);
  for (var k = 0u; k < 4u; k++) { atomicAdd(&bins[k * ${SCOPE_W * SCOPE_H}u + v[k] * ${SCOPE_W}u + x], 1u); }
  let uv = vec2f((c.b - y) / 1.8556, (c.r - y) / 1.5748);
  let q = vec2u(clamp((vec2f(uv.x, -uv.y) + 0.5) * ${f(SCOPE_H)}, vec2f(0.0), vec2f(${f(SCOPE_H - 1)})));
  atomicAdd(&bins[${4 * SCOPE_W * SCOPE_H}u + q.y * ${SCOPE_H}u + q.x], 1u);
}`
export const SCOPE_WORDS = 4 * SCOPE_W * SCOPE_H + SCOPE_H * SCOPE_H
