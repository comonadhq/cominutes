import { Params, aura, grain, noise, over, tint, wave } from "./common.wgsl";

@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var<storage, read> levels: array<vec2f>;

fn level(u: f32, lane: f32) -> f32 {
  let count = arrayLength(&levels);
  let at = clamp(u, 0.0, 1.0) * f32(count - 1u);
  let i = u32(floor(at));
  let j = min(i + 1u, count - 1u);
  let f = fract(at);
  let both = mix(levels[i], levels[j], f * f * (3.0 - 2.0 * f));
  return select(both.y, both.x, lane < 0.5);
}

@fragment fn fs_main(@location(0) uv: vec2f) -> @location(0) vec4f {
  let px = params.scale;
  let p = uv * params.size;
  let x = p.x / px;
  let lane = floor(min(uv.y, 0.999) * 2.0);
  let lane_half = params.size.y * 0.25;
  let y = p.y - (lane * 2.0 + 1.0) * lane_half;
  let seed = u32(lane) * 31u + 5u;

  let reach = (uv.x - params.pointer.x) * params.size.x / (60.0 * px);
  let touch = exp(-reach * reach) * params.focus;
  let u = uv.x - (uv.x - params.pointer.x) * touch * 0.3;

  let behind = (params.progress - uv.x) * params.size.x;
  let hot = exp(-abs(behind) / (select(16.0, 80.0, behind > 0.0) * px)) * params.energy;
  let raw = level(u, lane);
  let voiced = smoothstep(0.05, 0.2, raw);
  let fixed_grain = grain(u * 900.0, seed);
  let live_grain = noise(x * 0.35 - params.time * 16.0, seed + 3u);
  let detail = mix(fixed_grain, live_grain, hot * 0.8);
  let shaped = raw * mix(1.0, 0.55 + 0.65 * detail, voiced) * (0.86 + 0.18 * hot + 0.18 * touch);
  let amp = max(0.6 * px, clamp(shaped, 0.0, 1.0) * lane_half * 0.92);
  let core = max(0.6 * px, amp * (0.35 + 0.35 * grain(u * 700.0 + params.time * hot * 20.0, seed + 9u)));

  let color = select(params.system.rgb, params.mic.rgb, lane < 0.5);
  let played = smoothstep(-px, px, behind);
  let strength = mix(mix(0.5, 0.4, params.energy), 1.0, played) * mix(0.55, 1.0, voiced);
  let heat = max(hot, touch * 0.7);
  var result = wave(color, params.ink.rgb, y, amp, core, px, heat, params.light) * min(1.0, strength + touch * 0.35);

  let carrier = sin(x * 0.12 - params.time * 14.0) * raw * lane_half * 0.5;
  let thread = (1.0 - smoothstep(0.0, 1.1 * px, abs(y - carrier))) * hot * voiced * 0.5;
  result = over(tint(params.ink.rgb, thread * mix(1.0, 0.5, params.light)), result);
  result = over(result, aura(color, y, raw * lane_half * 0.7, lane_half, heat, params.light) * voiced);

  let edge = 1.0 - smoothstep(0.6, 1.0, abs(uv.y * 2.0 - 1.0));
  let beam = exp(-abs(behind) / (24.0 * px)) * 0.14 * params.energy * edge;
  result = over(result, tint(params.glow.rgb, beam));
  let guide = (1.0 - smoothstep(0.2 * px, 1.1 * px, abs((uv.x - params.pointer.x) * params.size.x))) * 0.3 * params.focus;
  return over(result, tint(params.ink.rgb, guide));
}
