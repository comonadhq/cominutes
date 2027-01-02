import { Params, clearance, hash, reach, ribbon, room, tint } from "./common.wgsl";

@group(0) @binding(0) var<uniform> params: Params;

struct Mote {
  @builtin(position) position: vec4f,
  @location(0) local: vec2f,
  @location(1) color: vec4f,
  @location(2) soft: f32,
}

@vertex fn vs_main(@builtin(vertex_index) v: u32, @builtin(instance_index) i: u32) -> Mote {
  var corners = array<vec2f, 6>(vec2f(-1.0, -1.0), vec2f(1.0, -1.0), vec2f(-1.0, 1.0), vec2f(-1.0, 1.0), vec2f(1.0, 1.0), vec2f(1.0, -1.0));
  let corner = corners[v];
  let size = params.size / params.scale;
  let a = hash(i * 7u + 1u);
  let b = hash(i * 7u + 2u);
  let c = hash(i * 7u + 3u);
  let depth = hash(i * 7u + 4u);
  let kind = hash(i * 7u + 5u);
  let t = params.time;

  var p: vec2f;
  var life = 1.0;
  var color = mix(params.mic.rgb, params.system.rgb, step(0.5, a));
  if (kind < 0.7) {
    let side = select(-1.0, 1.0, a < 0.5);
    let u = fract(b + t * (0.01 + 0.018 * depth));
    let span = reach(size, params.clear);
    let shape = ribbon(u, side, t, params.energy, params.clear, room(size, params.clear));
    let x = select(size.x - u * span, u * span, side > 0.0);
    let scatter = (c - 0.5) * 2.0;
    p = vec2f(x, shape.x + scatter * scatter * scatter * (shape.y * 1.6 + 40.0) + sin(t * 0.7 + a * 40.0) * 6.0);
    life = smoothstep(0.0, 0.08, u) * (1.0 - smoothstep(0.55, 1.0, u));
    color = select(params.system.rgb, params.mic.rgb, side > 0.0);
  } else {
    let rise = fract(b - t * (0.004 + 0.01 * depth));
    p = vec2f(a * size.x + sin(t * 0.3 + c * 30.0) * 14.0, rise * size.y);
    life = smoothstep(0.0, 0.15, rise) * (1.0 - smoothstep(0.7, 0.95, rise)) * 0.7;
  }

  p -= (params.pointer - 0.5) * params.focus * (10.0 + 40.0 * depth);
  let away = p - params.pointer * size;
  let dist = max(length(away), 0.001);
  let push = exp(-dist * dist / 14000.0) * params.focus;
  p += away / dist * push * (18.0 + 26.0 * depth);

  let near = smoothstep(0.9, 1.0, depth);
  let radius = mix(0.7 + 1.0 * depth, 8.0, near);
  let twinkle = 0.65 + 0.35 * sin(t * (0.6 + c) + a * 50.0);
  let density = step(hash(i * 7u + 6u), clamp(size.x / 1280.0, 0.3, 1.0));
  let open = clearance(p, params.clear) * density * life;
  let alpha = mix(0.6, 0.12, near) * twinkle * open * (0.8 + 0.4 * params.energy) * mix(1.0, 0.75, params.light);

  let at = (p + corner * radius * 2.5) / size;
  var mote: Mote;
  mote.position = vec4f(at.x * 2.0 - 1.0, 1.0 - at.y * 2.0, 0.0, 1.0);
  mote.local = corner * 2.5;
  mote.color = vec4f(mix(color, params.ink.rgb, 0.3 * (1.0 - params.light)), min(alpha + push * 0.3 * open, 1.0));
  mote.soft = near;
  return mote;
}

@fragment fn fs_main(mote: Mote) -> @location(0) vec4f {
  let d = length(mote.local);
  let core = 1.0 - smoothstep(mix(0.5, 0.0, mote.soft), 1.1, d);
  let halo = exp(-d * d * 0.9) * 0.22 * (1.0 - smoothstep(1.8, 2.5, d));
  return tint(mote.color.rgb, (core + halo) * mote.color.a);
}
