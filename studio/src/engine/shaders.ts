// Every shader the editor itself runs. Order: place (crop, lens, retouching) → denoise → blur → scene (light, white
// balance, masks, still in scene light) → the film engine, or the no-film curve → finish (curves, color, vignette).
import { BASE_K, BASE_N, BASE_TOP, LMS_OKLAB, P3_LMS, REC2020_LMS, REC2020_LUMA, REC2020_P3, invert, type Mat3 } from './color'
import { Layout } from './layout'
import { REACH } from './smart'
import { SPOT_STRIDE } from './heal'
import { WORK_WGSL } from '../video/spaces'

const f = (v: number) => (Number.isInteger(v) ? `${v}.0` : `${v}`)
/** A row matrix as WGSL, which takes columns. */
const m3 = (m: Mat3) => `mat3x3f(${[0, 3, 6, 1, 4, 7, 2, 5, 8].map((i) => f(m[i])).join(', ')})`

export const PLACE = new Layout('Place', [
  ['matrix', 9], 'k', 'aspect', 'lod', 'outW', 'outH', 'tileX', 'tileY', 'vignette', 'midpoint', 'caRed', 'caBlue', 'spots', 'cubic',
])
export const NOISE = new Layout('Noise', ['step', 'light', 'color', 'keepLight', 'keepColor', 'gain'])
export const BLUR = new Layout('Blur', ['dx', 'dy', 'fine', 'coarse', 'first'])

export const ADJUST = ['exposure', 'contrast', 'highlights', 'shadows', 'whites', 'blacks', 'temp', 'tint', 'saturation',
  'texture', 'clarity', 'dehaze', 'sharpness', 'noise'] as const
export const MASK_STRIDE = 4 + ADJUST.length
export const PART_STRIDE = 32

export const SCENE = new Layout('Scene', [
  ['matrix', 9], 'k', 'aspect', 'outW', 'outH', 'tileX', 'tileY', ['white', 9], 'baseline', 'exposure', 'contrast', 'highlights',
  'shadows', 'whites', 'blacks', 'texture', 'clarity', 'dehaze', 'sharpen', 'sharpenDetail', 'sharpenMask', 'purple', 'green',
  ['air', 3], 'masks', 'showMask', 'scale',
])

export const FINISH = new Layout('Finish', [
  'film', 'black', ['scan', 3], 'outW', 'outH', 'tileX', 'tileY', 'scale', 'depth', 'mono', 'vibrance', 'saturation', ['calibration', 9], 'shadowTint',
  ['hue', 8], ['sat', 8], ['lum', 8], ['bw', 8], 'mixing', 'points', ['point', 64],
  ['shadowsTone', 3], ['midTone', 3], ['highTone', 3], ['allTone', 3], 'pivot', 'soft', 'grading',
  'vignette', 'vMid', 'vRound', 'vFeather', 'vHighlights', 'grain', 'grainSize', 'grainRough',
])
export const VIEW = new Layout('View', [
  'canvasW', 'canvasH', 'x', 'y', 'w', 'h', 'u0', 'v0', 'u1', 'v1', 'clipping', 'mask', 'nearest', 'split',
])

const LUMA = `const LUMA = vec3f(${REC2020_LUMA.map(f).join(', ')});\n`
const OKLAB = `
const LAB = ${m3(LMS_OKLAB)};
const UNLAB = ${m3(invert(LMS_OKLAB)!)};
fn cube(v: vec3f) -> vec3f { return sign(v) * pow(abs(v), vec3f(1.0 / 3.0)); }
`
const PLACING = `
fn place(uv: vec2f) -> vec2f {
  let m = &P.matrix;
  let w = (*m)[6] * uv.x + (*m)[7] * uv.y + (*m)[8];
  let p = vec2f((*m)[0] * uv.x + (*m)[1] * uv.y + (*m)[2], (*m)[3] * uv.x + (*m)[4] * uv.y + (*m)[5]) / w;
  let d = (p - 0.5) * vec2f(P.aspect, 1.0);
  let r2 = dot(d, d) * 4.0 / (P.aspect * P.aspect + 1.0);
  return 0.5 + (p - 0.5) * (1.0 + P.k * r2);
}
`

/** Sixteen-bit RGB rows to a half-float texture. */
export const UPLOAD = `
@group(0) @binding(0) var<storage, read> words: array<u32>;
@group(0) @binding(1) var<uniform> u: vec4u;       // width, rows, first row, scale as bits
@group(0) @binding(2) var target_: texture_storage_2d<rgba16float, write>;
fn word(i: u32) -> f32 { return f32((words[i >> 1u] >> ((i & 1u) * 16u)) & 0xffffu); }
@compute @workgroup_size(8, 8) fn main(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= u.x || id.y >= u.y) { return; }
  let i = (id.y * u.x + id.x) * 3u;
  let c = vec3f(word(i), word(i + 1u), word(i + 2u)) * bitcast<f32>(u.w);
  textureStore(target_, vec2u(id.x, id.y + u.z), vec4f(c, 1.0));
}`

export const HALVE = `
@group(0) @binding(0) var source: texture_2d<f32>;
@group(0) @binding(1) var target_: texture_storage_2d<rgba16float, write>;
@compute @workgroup_size(8, 8) fn main(@builtin(global_invocation_id) id: vec3u) {
  let size = textureDimensions(target_);
  if (any(id.xy >= size)) { return; }
  let last = vec2i(textureDimensions(source)) - 1;
  let p = vec2i(id.xy) * 2;
  var c = vec4f(0.0);
  for (var y = 0; y < 2; y++) { for (var x = 0; x < 2; x++) { c += textureLoad(source, min(p + vec2i(x, y), last), 0); } }
  textureStore(target_, id.xy, c * 0.25);
}`

export const PLACE_SHADER = PLACE.wgsl + `
@group(0) @binding(0) var<storage, read> P: Place;
@group(0) @binding(1) var<storage, read> spots: array<f32>;
@group(0) @binding(2) var photo: texture_2d<f32>;
@group(0) @binding(3) var smooth_: sampler;
@group(0) @binding(4) var target_: texture_storage_2d<rgba16float, write>;
${PLACING}
fn cubic(uv: vec2f) -> vec3f {  // Catmull-Rom from nine bilinear reads
  let size = vec2f(textureDimensions(photo));
  let p = uv * size;
  let c = floor(p - 0.5) + 0.5;
  let t = p - c;
  let w0 = t * (-0.5 + t * (1.0 - 0.5 * t));
  let w1 = 1.0 + t * t * (-2.5 + 1.5 * t);
  let w2 = t * (0.5 + t * (2.0 - 1.5 * t));
  let w3 = t * t * (-0.5 + 0.5 * t);
  let w12 = w1 + w2;
  let p0 = (c - 1.0) / size; let p12 = (c + w2 / w12) / size; let p3 = (c + 2.0) / size;
  var s = vec3f(0.0);
  s += tap(vec2f(p0.x, p0.y)) * w0.x * w0.y; s += tap(vec2f(p12.x, p0.y)) * w12.x * w0.y; s += tap(vec2f(p3.x, p0.y)) * w3.x * w0.y;
  s += tap(vec2f(p0.x, p12.y)) * w0.x * w12.y; s += tap(vec2f(p12.x, p12.y)) * w12.x * w12.y; s += tap(vec2f(p3.x, p12.y)) * w3.x * w12.y;
  s += tap(vec2f(p0.x, p3.y)) * w0.x * w3.y; s += tap(vec2f(p12.x, p3.y)) * w12.x * w3.y; s += tap(vec2f(p3.x, p3.y)) * w3.x * w3.y;
  return max(s, vec3f(0.0));
}
fn tap(uv: vec2f) -> vec3f { return textureSampleLevel(photo, smooth_, uv, P.lod).rgb; }
fn plain(uv: vec2f) -> vec3f { if (P.cubic > 0.5) { return cubic(uv); } return tap(uv); }
/** How far a place is from the line of a retouch, in photo heights. */
fn away(uv: vec2f, first: u32, n: u32) -> f32 {
  let shape = vec2f(P.aspect, 1.0);
  var a = (vec2f(spots[first], spots[first + 1u]) - uv) * shape;
  var least = dot(a, a);
  for (var i = 1u; i < n; i++) {
    let b = (vec2f(spots[first + i * 2u], spots[first + i * 2u + 1u]) - uv) * shape;
    let along = b - a;
    let q = a + along * clamp(-dot(a, along) / max(dot(along, along), 1e-14), 0.0, 1.0);
    least = min(least, dot(q, q));
    a = b;
  }
  return sqrt(least);
}
fn retouched(uv: vec2f) -> vec3f {
  var c = plain(uv);
  let shape = vec2f(P.aspect, 1.0);
  for (var i = 0u; i < u32(P.spots); i++) {
    let s = i * ${SPOT_STRIDE}u;
    if (any(uv < vec2f(spots[s + 12u], spots[s + 13u])) || any(uv > vec2f(spots[s + 14u], spots[s + 15u]))) { continue; }
    let radius = spots[s + 2u];
    let d = away(uv, u32(spots[s + 6u]), u32(spots[s + 7u])) / radius;
    if (d >= 1.0) { continue; }
    let offset = vec2f(spots[s], spots[s + 1u]);
    var v = plain(uv + offset);
    if (spots[s + 5u] > 0.5) {
      // Healing: keep the copied texture, and take its light from around the stroke (a membrane between ring points).
      var sum = vec3f(0.0);
      var weight = 0.0;
      let first = u32(spots[s + 8u]);
      let lod = max(P.lod, spots[s + 11u]);
      for (var k = 0u; k < u32(spots[s + 9u]); k++) {
        let ring = vec2f(spots[first + k * 2u], spots[first + k * 2u + 1u]);
        let gap = (uv - ring) * shape / radius;
        let w = 1.0 / (dot(gap, gap) + 0.01) - spots[s + 10u];
        if (w <= 0.0) { continue; }
        sum += w * (textureSampleLevel(photo, smooth_, ring, lod).rgb - textureSampleLevel(photo, smooth_, ring + offset, lod).rgb);
        weight += w;
      }
      v = max(v + sum / max(weight, 1e-6), vec3f(0.0));
    }
    c = mix(c, v, spots[s + 4u] * (1.0 - smoothstep(1.0 - max(spots[s + 3u], 0.02), 1.0, d)));
  }
  return c;
}
@compute @workgroup_size(8, 8) fn main(@builtin(global_invocation_id) id: vec3u) {
  if (any(id.xy >= textureDimensions(target_))) { return; }
  let uv = (vec2f(id.xy) + vec2f(P.tileX, P.tileY) + 0.5) / vec2f(P.outW, P.outH);
  // Around a tile there is a margin that blurring reads. Where that runs off the picture, repeat its edge.
  let half = 0.5 / vec2f(P.outW, P.outH);
  let s = place(clamp(uv, half, 1.0 - half));
  var c = retouched(s);
  if (P.caRed != 0.0) { c.r = retouched(0.5 + (s - 0.5) * (1.0 + P.caRed)).r; }
  if (P.caBlue != 0.0) { c.b = retouched(0.5 + (s - 0.5) * (1.0 + P.caBlue)).b; }
  if (P.vignette != 0.0) {
    let d = (s - 0.5) * vec2f(P.aspect, 1.0);
    let r2 = dot(d, d) * 4.0 / (P.aspect * P.aspect + 1.0);
    c *= exp2(P.vignette * pow(r2, mix(2.0, 0.6, P.midpoint)));
  }
  let inside = all(s >= vec2f(0.0)) && all(s <= vec2f(1.0));
  textureStore(target_, id.xy, vec4f(select(vec3f(0.0), c, inside), select(0.0, 1.0, inside)));
}`

// Wavelet-style smoothing in a square-root space, where a sensor's noise is about the same at every brightness.
export const NOISE_SHADER = NOISE.wgsl + LUMA + `
@group(0) @binding(0) var<storage, read> P: Noise;
@group(0) @binding(1) var source: texture_2d<f32>;
@group(0) @binding(2) var target_: texture_storage_2d<rgba16float, write>;
@compute @workgroup_size(8, 8) fn enter(@builtin(global_invocation_id) id: vec3u) {
  if (any(id.xy >= textureDimensions(target_))) { return; }
  let c = textureLoad(source, id.xy, 0);
  let s = sqrt(max(c.rgb * P.gain, vec3f(0.0)));
  let l = dot(s, LUMA);
  textureStore(target_, id.xy, vec4f(l, s.r - l, s.b - l, c.a));
}
@compute @workgroup_size(8, 8) fn leave(@builtin(global_invocation_id) id: vec3u) {
  if (any(id.xy >= textureDimensions(target_))) { return; }
  let v = textureLoad(source, id.xy, 0);
  let r = v.x + v.y; let b = v.x + v.z;
  let g = (v.x - LUMA.r * r - LUMA.b * b) / LUMA.g;
  let s = max(vec3f(r, g, b), vec3f(0.0));
  textureStore(target_, id.xy, vec4f(s * s / P.gain, v.a));
}
@compute @workgroup_size(8, 8) fn smooth_(@builtin(global_invocation_id) id: vec3u) {
  let size = vec2i(textureDimensions(target_));
  let p = vec2i(id.xy);
  if (any(p >= size)) { return; }
  let c = textureLoad(source, p, 0);
  let kernel = array<f32, 3>(0.375, 0.25, 0.0625);
  var light = c.x * kernel[0] * kernel[0]; var lw = kernel[0] * kernel[0];
  var color = c.yz * kernel[0] * kernel[0]; var cw = lw;
  let step = i32(P.step);
  for (var y = -2; y <= 2; y++) { for (var x = -2; x <= 2; x++) {
    if (x == 0 && y == 0) { continue; }
    let s = textureLoad(source, clamp(p + vec2i(x, y) * step, vec2i(0), size - 1), 0);
    let k = kernel[abs(x)] * kernel[abs(y)];
    let dl = s.x - c.x;
    let dc = s.yz - c.yz;
    let wl = k * exp(-dl * dl * P.light) * step_on(P.light);
    let wc = k * exp(-dl * dl * P.keepColor - dot(dc, dc) * P.color) * step_on(P.color);
    light += s.x * wl; lw += wl;
    color += s.yz * wc; cw += wc;
  } }
  textureStore(target_, p, vec4f(mix(light / lw, c.x, P.keepLight), color / cw, c.w));
}
fn step_on(v: f32) -> f32 { return select(0.0, 1.0, v > 0.0); }`

/** log2 light blurred by two widths at once, for sharpening and texture. */
export const BLUR_SHADER = BLUR.wgsl + LUMA + `
@group(0) @binding(0) var<storage, read> P: Blur;
@group(0) @binding(1) var source: texture_2d<f32>;
@group(0) @binding(2) var target_: texture_storage_2d<rgba16float, write>;
@compute @workgroup_size(8, 8) fn main(@builtin(global_invocation_id) id: vec3u) {
  let size = vec2i(textureDimensions(target_));
  let p = vec2i(id.xy);
  if (any(p >= size)) { return; }
  let n = min(i32(ceil(max(P.fine, P.coarse) * 2.6)), 14);
  var sum = vec2f(0.0); var weight = vec2f(0.0);
  for (var i = -n; i <= n; i++) {
    let c = textureLoad(source, clamp(p + vec2i(i32(P.dx), i32(P.dy)) * i, vec2i(0), size - 1), 0);
    var v = c.xy;
    if (P.first > 0.5) { v = vec2f(log2(max(dot(c.rgb, LUMA), 6e-5))); }
    let w = exp(-0.5 * f32(i * i) / vec2f(max(P.fine * P.fine, 1e-3), max(P.coarse * P.coarse, 1e-3)));
    sum += v * w; weight += w;
  }
  textureStore(target_, p, vec4f(sum / weight, 0.0, 0.0));
}`

export const SCENE_SHADER = SCENE.wgsl + LUMA + OKLAB + `
@group(0) @binding(0) var<storage, read> P: Scene;
@group(0) @binding(1) var<storage, read> masks: array<f32>;
@group(0) @binding(2) var<storage, read> parts: array<f32>;
@group(0) @binding(3) var source: texture_2d<f32>;
@group(0) @binding(4) var blurred: texture_2d<f32>;
@group(0) @binding(5) var tone: texture_2d<f32>;
@group(0) @binding(6) var haze: texture_2d<f32>;
@group(0) @binding(7) var brushes: texture_2d_array<f32>;
@group(0) @binding(8) var smooth_: sampler;
@group(0) @binding(9) var target_: texture_storage_2d<rgba16float, write>;
const LMS = ${m3(REC2020_LMS)};
${PLACING}
fn ramp(a: f32, b: f32, x: f32) -> f32 { return smoothstep(a, max(b, a + 1e-4), x); }
fn part(i: u32, uv: vec2f, value: f32, lab: vec3f) -> f32 {
  let s = i * ${PART_STRIDE}u;
  let kind = u32(parts[s]);
  let shape = vec2f(P.aspect, 1.0);
  let a = vec2f(parts[s + 4u], parts[s + 5u]);
  let b = vec2f(parts[s + 6u], parts[s + 7u]);
  var w = 0.0;
  if (kind == 0u) {
    w = textureSampleLevel(brushes, smooth_, uv, u32(parts[s + 9u]), 0.0).r;
  } else if (kind == 1u) {
    let along = (b - a) * shape;
    w = 1.0 - smoothstep(0.0, 1.0, dot((uv - a) * shape, along) / max(dot(along, along), 1e-8));
  } else if (kind == 2u) {
    let d = (uv - a) * shape;
    let c = cos(parts[s + 8u]); let n = sin(parts[s + 8u]);
    let e = vec2f(d.x * c + d.y * n, d.y * c - d.x * n) / max(b, vec2f(1e-4));
    w = 1.0 - ramp(1.0 - parts[s + 3u], 1.0, length(e));
  } else if (kind == 3u) {
    let t = vec4f(parts[s + 10u], parts[s + 11u], parts[s + 12u], parts[s + 13u]);
    w = select(ramp(t.x, t.y, value), 1.0, t.y <= 0.0) * select(1.0 - ramp(t.z, t.w, value), 1.0, t.z >= 1.0);
  } else if (kind == 5u) {
    // As it was selected, or with its edge moved or softened, going by how far each place is from it.
    let layer = u32(parts[s + 9u]);
    let far = (textureSampleLevel(brushes, smooth_, uv, layer + 1u, 0.0).r * 255.0 - 128.0) * ${(REACH / 127).toFixed(5)};
    let soft = parts[s + 3u] * 40.0;
    let grow = parts[s + 4u] * 24.0;
    let moved = smoothstep(-soft - 0.75, soft + 0.75, far + grow);
    w = mix(textureSampleLevel(brushes, smooth_, uv, layer, 0.0).r, moved, min(1.0, (soft + abs(grow)) * 0.5));
  } else {
    var d = 9.0;
    for (var k = 0u; k < u32(parts[s + 15u]); k++) {
      let q = lab - vec3f(parts[s + 16u + k * 3u], parts[s + 17u + k * 3u], parts[s + 18u + k * 3u]);
      d = min(d, length(q * vec3f(0.35, 1.0, 1.0)));
    }
    w = 1.0 - ramp(parts[s + 14u] * 0.45, parts[s + 14u], d);
  }
  return select(w, 1.0 - w, parts[s + 2u] > 0.5);
}
fn mask(i: u32, uv: vec2f, value: f32, lab: vec3f) -> f32 {
  let m = i * ${MASK_STRIDE}u;
  var w = 0.0;
  let first = u32(masks[m + 1u]);
  for (var k = first; k < first + u32(masks[m + 2u]); k++) {
    let v = part(k, uv, value, lab);
    let op = parts[k * ${PART_STRIDE}u + 1u];
    if (op < 0.5) { w = 1.0 - (1.0 - w) * (1.0 - v); } else if (op < 1.5) { w *= 1.0 - v; } else { w *= v; }
  }
  return select(w, 1.0 - w, masks[m] > 0.5);
}
@compute @workgroup_size(8, 8) fn main(@builtin(global_invocation_id) id: vec3u) {
  let p = vec2i(id.xy);
  if (any(p >= vec2i(textureDimensions(target_)))) { return; }
  let s = textureLoad(source, p, 0);
  let uv = place((vec2f(p) + vec2f(P.tileX, P.tileY) + 0.5) / vec2f(P.outW, P.outH));
  let raw = max(s.rgb, vec3f(0.0));
  let l = log2(max(dot(raw, LUMA), 6e-5));
  let area = textureSampleLevel(tone, smooth_, uv, 0.0);
  let broad = area.x * l + area.y;
  let near = area.z * l + area.w;
  let soft = textureLoad(blurred, p, 0).xy;
  let w9 = &P.white;
  var c = max(vec3f(dot(raw, vec3f((*w9)[0], (*w9)[1], (*w9)[2])), dot(raw, vec3f((*w9)[3], (*w9)[4], (*w9)[5])),
                    dot(raw, vec3f((*w9)[6], (*w9)[7], (*w9)[8]))), vec3f(0.0));

  // What this pixel is asked for: the whole photo's settings plus its share of every mask's.
  let shown = c * exp2(P.baseline);
  let bright = pow(max(dot(shown, LUMA), 0.0), ${f(BASE_N)});
  let value = pow(${f(BASE_TOP)} * bright / (bright + ${f(BASE_K)}), 1.0 / 2.2);
  let lab = LAB * cube(LMS * shown);
  var a = array<f32, ${ADJUST.length}>(P.exposure, P.contrast, P.highlights, P.shadows, P.whites, P.blacks, 0.0, 0.0, 0.0,
                                        P.texture, P.clarity, P.dehaze, 0.0, 0.0);
  for (var i = 0u; i < u32(P.masks); i++) {
    let w = mask(i, uv, value, lab);
    if (P.showMask >= 0.0) {
      if (u32(P.showMask) == i) { textureStore(target_, p, vec4f(w, w, w, 1.0)); return; }
      continue;
    }
    let m = i * ${MASK_STRIDE}u;
    for (var k = 0u; k < ${ADJUST.length}u; k++) { a[k] += w * masks[m + 3u] * masks[m + 4u + k]; }
  }

  c *= vec3f(exp2(a[6] * 0.45 + a[7] * 0.18), exp2(-a[7] * 0.36), exp2(-a[6] * 0.45 + a[7] * 0.18));

  // Fringes: thin purple or green edges next to strong contrast.
  if (P.purple + P.green > 0.0) {
    let t = LAB * cube(LMS * c);
    let edge = smoothstep(0.25, 1.2, abs(l - soft.y) + abs(l - near) * 0.5);
    let toPurple = smoothstep(0.0, 0.05, t.y - 0.3 * abs(t.z)) * step(t.z, 0.02);
    let toGreen = smoothstep(0.0, 0.05, -t.y - 0.3 * abs(t.z));
    let k = clamp(edge * (toPurple * P.purple + toGreen * P.green), 0.0, 1.0);
    c = mix(c, vec3f(dot(c, LUMA)), k);
  }

  let dh = a[11];
  if (dh != 0.0) {
    let h = textureSampleLevel(haze, smooth_, uv, 0.0);
    let thick = clamp(h.x * l + h.y, 0.0, 1.0);
    let air = vec3f(P.air[0], P.air[1], P.air[2]);
    if (dh > 0.0) {
      let through = max(1.0 - dh * 0.9 * thick, 0.12);
      c = max((c - air * (1.0 - through)) / through, c * 0.02);
      c *= 1.0 + 0.35 * dh * thick;
    } else {
      c = mix(c, air, -dh * (0.15 + 0.5 * thick));
    }
  }

  // Tone, in stops from mid gray. Broad areas move together, so detail inside them keeps its contrast.
  let ev = P.baseline + a[0];
  // Each step works on what the last one gave and has a slope under one, so together they never turn light into
  // darker than what was darker, however the photo's and the masks' settings add up.
  for (var i = 1u; i < 6u; i++) { a[i] = clamp(a[i], -1.5, 1.5); }
  let gap = l - broad;
  var z = broad + ev + 2.474;
  let zm = z + 0.6 * gap;
  z += a[1] * 0.55 * zm / (1.0 + zm * zm / 14.0);
  z += a[2] * 1.7 * smoothstep(-0.6, 3.6, z);
  z += a[3] * 1.9 * (1.0 - smoothstep(-5.2, 0.3, z)) * smoothstep(-11.0, -6.0, z);
  z += a[4] * 1.1 * smoothstep(0.6, 3.4, z + gap);
  z += a[5] * 1.6 * (1.0 - smoothstep(-6.5, -1.6, z + gap));
  let zp = z + gap;
  var up = z - broad - 2.474;
  up += a[10] * 0.75 * clamp(l - near, -2.0, 2.0) * exp(-z * z / 22.0);
  up += a[9] * 0.9 * clamp(l - soft.y, -0.9, 0.9);
  // Sharpening, held back on halos and, with masking, on what is not an edge.
  let fine = l - soft.x;
  let limit = mix(0.12, 0.9, P.sharpenDetail);
  let edges = mix(1.0, smoothstep(0.02, 0.16, abs(l - soft.y)), P.sharpenMask);
  let quiet = smoothstep(-9.0, -5.0, zp);
  up += (P.sharpen * 1.6 * edges + a[12] * 1.5) * quiet * limit * tanh(fine / limit);
  if (a[13] > 0.0) { up -= a[13] * 0.8 * (l - soft.y) * exp(-abs(l - soft.y) * 6.0); }
  c *= exp2(up);
  if (a[8] != 0.0) { c = max(mix(vec3f(dot(c, LUMA)), c, max(1.0 + a[8], 0.0)), vec3f(0.0)); }
  textureStore(target_, p, vec4f(min(c, vec3f(4096.0)), s.a));
}`

/** Scene light through a film's table of colors (see bake.ts), then `lift` times as bright. */
export const TABLE_SHADER = WORK_WGSL + `
@group(0) @binding(0) var<uniform> lift: vec4f;
@group(0) @binding(1) var source: texture_2d<f32>;
@group(0) @binding(2) var table: texture_3d<f32>;
@group(0) @binding(3) var smooth_: sampler;
@group(0) @binding(4) var target_: texture_storage_2d<rgba16float, write>;
@compute @workgroup_size(8, 8) fn main(@builtin(global_invocation_id) id: vec3u) {
  if (any(id.xy >= textureDimensions(target_))) { return; }
  let n = f32(textureDimensions(table).x);
  let at = clamp(to_work(textureLoad(source, id.xy, 0).rgb), vec3f(0.0), vec3f(1.0));
  let c = textureSampleLevel(table, smooth_, (at * (n - 1.0) + 0.5) / n, 0.0).rgb;
  textureStore(target_, id.xy, vec4f(min(c * c * c * lift.x, vec3f(1.0)), 1.0));
}`

export const FINISH_SHADER = FINISH.wgsl + OKLAB + `
@group(0) @binding(0) var<storage, read> P: Finish;
@group(0) @binding(1) var source: texture_2d<f32>;
@group(0) @binding(2) var curves: texture_2d<f32>;
@group(0) @binding(3) var target_: texture_storage_2d<rgba16float, write>;
const LMS = ${m3(P3_LMS)};
const UNLMS = ${m3(invert(P3_LMS)!)};
const TO_P3 = ${m3(REC2020_P3)};
const BAND = array<f32, 9>(29.0, 58.0, 103.0, 142.0, 196.0, 256.0, 304.0, 344.0, 389.0);
fn encode(v: vec3f) -> vec3f {
  let c = max(v, vec3f(0.0));
  return select(1.055 * pow(c, vec3f(1.0 / 2.4)) - 0.055, c * 12.92, c <= vec3f(0.0031308));
}
fn decode(v: vec3f) -> vec3f {
  let c = max(v, vec3f(0.0));
  return select(pow((c + 0.055) / 1.055, vec3f(2.4)), c / 12.92, c <= vec3f(0.04045));
}
fn curve(v: vec3f) -> vec3f {
  let x = clamp(v, vec3f(0.0), vec3f(1.0)) * 1023.0;
  let i = min(vec3i(x), vec3i(1022));
  let t = x - vec3f(i);
  return vec3f(mix(textureLoad(curves, vec2i(i.r, 0), 0).r, textureLoad(curves, vec2i(i.r + 1, 0), 0).r, t.r),
               mix(textureLoad(curves, vec2i(i.g, 0), 0).g, textureLoad(curves, vec2i(i.g + 1, 0), 0).g, t.g),
               mix(textureLoad(curves, vec2i(i.b, 0), 0).b, textureLoad(curves, vec2i(i.b + 1, 0), 0).b, t.b));
}
fn hash(p: vec2f) -> f32 {
  var q = vec2u(vec2i(p) + 65536);
  q = q * 1664525u + 1013904223u;
  q.x += q.y * 1664525u; q.y += q.x * 1664525u;
  q ^= q >> vec2u(16u);
  q.x += q.y * 1664525u;
  return f32(q.x ^ (q.x >> 16u)) / 4294967295.0;
}
fn clump(p: vec2f) -> f32 {
  let i = floor(p); let t = fract(p); let s = t * t * (3.0 - 2.0 * t);
  return mix(mix(hash(i), hash(i + vec2f(1.0, 0.0)), s.x), mix(hash(i + vec2f(0.0, 1.0)), hash(i + 1.0), s.x), s.y) - 0.5;
}
@compute @workgroup_size(8, 8) fn main(@builtin(global_invocation_id) id: vec3u) {
  if (any(id.xy >= textureDimensions(target_))) { return; }
  let s = textureLoad(source, id.xy, 0);
  let at = vec2f(id.xy) + vec2f(P.tileX, P.tileY) + 0.5;
  var c = s.rgb;
  if (P.film < 0.5) {
    // No film: a logistic curve in log exposure, channel by channel, as film and sensors with JPEG curves do.
    let x = pow(max(TO_P3 * c, vec3f(0.0)), vec3f(${f(BASE_N)}));
    c = ${f(BASE_TOP)} * x / (x + ${f(BASE_K)});
  }
  c *= vec3f(P.scan[0], P.scan[1], P.scan[2]);
  c = max((c - P.black) / (1.0 - P.black), vec3f(0.0));
  let m = &P.calibration;
  c = vec3f(dot(c, vec3f((*m)[0], (*m)[1], (*m)[2])), dot(c, vec3f((*m)[3], (*m)[4], (*m)[5])), dot(c, vec3f((*m)[6], (*m)[7], (*m)[8])));

  if (P.vignette != 0.0) {
    let size = vec2f(P.outW, P.outH);
    let ratio = mix(vec2f(1.0), size / min(size.x, size.y), clamp(1.0 - max(P.vRound, 0.0), 0.0, 1.0));
    let q = abs((at / size - 0.5) * 2.0 * size / min(size.x, size.y)) / ratio;
    let power = mix(2.0, 8.0, max(-P.vRound, 0.0));
    let d = pow(pow(q.x, power) + pow(q.y, power), 1.0 / power) / pow(2.0, 1.0 / power);
    let start = mix(0.1, 1.0, P.vMid);
    let v = smoothstep(start - P.vFeather * 0.6, start + P.vFeather * 0.6 + 0.01, d);
    let keep = P.vHighlights * smoothstep(0.4, 1.0, max(c.r, max(c.g, c.b)));
    c *= exp2(P.vignette * 2.6 * v * (1.0 - keep));
  }

  var e = curve(encode(c));
  let light = dot(e, vec3f(0.23, 0.69, 0.08));
  e += vec3f(1.0, -1.0, 1.0) * P.shadowTint * 0.06 * (1.0 - smoothstep(0.0, 0.45, light));

  var lab = LAB * cube(LMS * decode(e));
  var L = lab.x;
  var ab = lab.yz;
  var chroma = length(ab);
  var hue = atan2(ab.y, ab.x);
  if (P.mixing > 0.5) {
    var degrees = hue * 57.29578;
    if (degrees < 29.0) { degrees += 360.0; }
    var band = 0u;
    for (var i = 0u; i < 8u; i++) { if (degrees >= BAND[i]) { band = i; } }
    let next = (band + 1u) % 8u;
    let t = smoothstep(0.0, 1.0, (degrees - BAND[band]) / (BAND[band + 1u] - BAND[band]));
    let sure = smoothstep(0.0, 0.045, chroma);
    if (P.mono > 0.5) {
      L *= 1.0 + mix(P.bw[band], P.bw[next], t) * 0.6 * smoothstep(0.0, 0.12, chroma);
    } else {
      hue += mix(P.hue[band], P.hue[next], t) * 0.55;
      chroma *= max(1.0 + mix(P.sat[band], P.sat[next], t) * sure, 0.0);
      L *= 1.0 + mix(P.lum[band], P.lum[next], t) * 0.45 * smoothstep(0.0, 0.12, chroma);
    }
  }
  for (var i = 0u; i < u32(P.points); i++) {
    let q = i * 8u;
    let there = P.point[q + 1u] * vec2f(cos(P.point[q + 2u]), sin(P.point[q + 2u]));
    let here = chroma * vec2f(cos(hue), sin(hue));
    let d = length(vec3f((L - P.point[q]) * 0.45, here - there)) / P.point[q + 6u];
    let w = 1.0 - smoothstep(0.45, 1.0, d);
    hue += w * P.point[q + 3u] * 0.9;
    chroma *= max(1.0 + w * P.point[q + 4u], 0.0);
    L *= 1.0 + w * P.point[q + 5u] * 0.4;
  }
  // Vibrance leaves already strong colors, and skin, mostly alone.
  let toSkin = (hue - 0.95) / 0.35;
  let skin = exp(-toSkin * toSkin) * 0.5;
  chroma *= max(1.0 + P.vibrance * (1.0 - smoothstep(0.05, 0.28, chroma)) * (1.0 - skin * step(0.0, P.vibrance)), 0.0);
  chroma *= max(1.0 + P.saturation, 0.0);
  if (P.mono > 0.5) { chroma = 0.0; }
  ab = chroma * vec2f(cos(hue), sin(hue));

  if (P.grading > 0.5) {
    let low = 1.0 - smoothstep(P.pivot - P.soft, P.pivot + 0.08, L);
    let high = smoothstep(P.pivot - 0.08, P.pivot + P.soft, L);
    let mid = max(1.0 - low - high, 0.0);
    let t = low * vec3f(P.shadowsTone[0], P.shadowsTone[1], P.shadowsTone[2]) + mid * vec3f(P.midTone[0], P.midTone[1], P.midTone[2])
          + high * vec3f(P.highTone[0], P.highTone[1], P.highTone[2]) + vec3f(P.allTone[0], P.allTone[1], P.allTone[2]);
    ab += t.xy * smoothstep(0.0, 0.15, L) * (1.0 - 0.7 * smoothstep(0.85, 1.0, L));
    L = max(L * (1.0 + t.z * 0.35), 0.0);
  }
  let lms = UNLAB * vec3f(L, ab);
  var o = UNLMS * (lms * lms * lms);
  // Colors past the display are drawn towards gray at the same lightness, not clipped channel by channel.
  let gray = clamp(L * L * L, 0.0, 1.0);
  let low = min(o.r, min(o.g, o.b));
  if (low < 0.0) { o = mix(vec3f(gray), o, clamp(gray / max(gray - low, 1e-6), 0.0, 1.0)); }
  let top = max(o.r, max(o.g, o.b));
  if (top > 1.0 && gray < 0.999) { o = mix(o, mix(vec3f(gray), o, (1.0 - gray) / (top - gray)), 0.7); }
  e = clamp(encode(o), vec3f(0.0), vec3f(1.0));

  if (P.grain > 0.0) {
    let q = at / P.scale / P.grainSize;
    let n = clump(q) * (1.0 - 0.5 * P.grainRough) + clump(q * 0.47 + 31.0) * P.grainRough;
    let v = dot(e, vec3f(0.23, 0.69, 0.08));
    e = clamp(e + n * P.grain * 0.55 * min(1.0, pow(P.grainSize * P.scale, 0.7)) * (0.35 + 2.6 * v * (1.0 - v)), vec3f(0.0), vec3f(1.0));
  }
  if (P.depth > 0.0) { e += (hash(at) + hash(at + 911.0) - 1.0) / P.depth; }
  textureStore(target_, id.xy, vec4f(select(vec3f(0.0), e, s.a > 0.5 || P.film > 0.5), 1.0));
}`

export const COUNT_SHADER = `
@group(0) @binding(0) var source: texture_2d<f32>;
@group(0) @binding(1) var<storage, read_write> bins: array<atomic<u32>, 1024>;
@compute @workgroup_size(8, 8) fn main(@builtin(global_invocation_id) id: vec3u) {
  let p = id.xy * 2u;
  if (any(p >= textureDimensions(source))) { return; }
  let c = textureLoad(source, p, 0).rgb;
  let v = vec4u(clamp(vec4f(c, dot(c, vec3f(0.23, 0.69, 0.08))) * 255.0 + 0.5, vec4f(0.0), vec4f(255.0)));
  atomicAdd(&bins[v.r], 1u); atomicAdd(&bins[256u + v.g], 1u); atomicAdd(&bins[512u + v.b], 1u); atomicAdd(&bins[768u + v.a], 1u);
}`

export const VIEW_SHADER = VIEW.wgsl + `
struct Out { @builtin(position) at: vec4f, @location(0) uv: vec2f }
@group(0) @binding(0) var<storage, read> P: View;
@group(0) @binding(1) var photo: texture_2d<f32>;
@group(0) @binding(2) var mask: texture_2d<f32>;
@group(0) @binding(3) var smooth_: sampler;
@vertex fn corner(@builtin(vertex_index) i: u32) -> Out {
  let q = vec2f(f32(i & 1u), f32(i >> 1u));
  let p = (vec2f(P.x, P.y) + q * vec2f(P.w, P.h)) / vec2f(P.canvasW, P.canvasH);
  return Out(vec4f(p.x * 2.0 - 1.0, 1.0 - p.y * 2.0, 0.0, 1.0), mix(vec2f(P.u0, P.v0), vec2f(P.u1, P.v1), q));
}
@fragment fn paint(v: Out) -> @location(0) vec4f {
  var c: vec3f;
  if (P.nearest > 0.5) { c = textureLoad(photo, vec2i(v.uv * vec2f(textureDimensions(photo))), 0).rgb; }
  else { c = textureSampleLevel(photo, smooth_, v.uv, 0.0).rgb; }
  if (P.clipping > 0.5) {
    if (any(c >= vec3f(0.9985))) { c = vec3f(0.93, 0.2, 0.16); } else if (all(c <= vec3f(0.0025))) { c = vec3f(0.2, 0.4, 0.95); }
  }
  if (P.mask > 0.5) { c = mix(c, vec3f(0.84, 0.19, 0.16), 0.62 * textureSampleLevel(mask, smooth_, v.uv, 0.0).r); }
  return vec4f(c, 1.0);
}`

/** For export: into the wanted color space, as bytes or sixteen-bit values packed two to a word. */
export const PACK_SHADER = `
struct Pack { matrix: mat3x3f, size: vec2u, deep: u32, convert: u32 }
@group(0) @binding(0) var<uniform> P: Pack;
@group(0) @binding(1) var source: texture_2d<f32>;
@group(0) @binding(2) var<storage, read_write> out: array<u32>;
fn decode(c: vec3f) -> vec3f { return select(pow((c + 0.055) / 1.055, vec3f(2.4)), c / 12.92, c <= vec3f(0.04045)); }
fn encode(c: vec3f) -> vec3f { return select(1.055 * pow(c, vec3f(1.0 / 2.4)) - 0.055, c * 12.92, c <= vec3f(0.0031308)); }
@compute @workgroup_size(8, 8) fn main(@builtin(global_invocation_id) id: vec3u) {
  if (any(id.xy >= P.size)) { return; }
  var c = clamp(textureLoad(source, id.xy, 0).rgb, vec3f(0.0), vec3f(1.0));
  if (P.convert > 0u) {
    let linear = P.matrix * decode(c);
    let gray = dot(linear, vec3f(0.2126, 0.7152, 0.0722));
    let low = min(linear.r, min(linear.g, linear.b));
    var o = linear;
    if (low < 0.0) { o = mix(linear, mix(vec3f(gray), linear, gray / max(gray - low, 1e-6)), 0.6); }
    c = encode(clamp(o, vec3f(0.0), vec3f(1.0)));
  }
  let i = id.y * P.size.x + id.x;
  if (P.deep > 0u) {
    let v = vec3u(c * 65535.0 + 0.5);
    out[i * 2u] = v.r | (v.g << 16u); out[i * 2u + 1u] = v.b | 0xffff0000u;
  } else { out[i] = pack4x8unorm(vec4f(c, 1.0)); }
}`
