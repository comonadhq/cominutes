import { Params, aura, grain, noise, over, tint, wave } from "./common.wgsl";

@group(0) @binding(0) var<uniform> params: Params;

fn speech(t: f32, lane: u32) -> f32 {
  let turn = sin(t * 1.15 + 0.6 * sin(t * 0.37));
  let share = select(smoothstep(0.25, -0.35, turn), smoothstep(-0.25, 0.35, turn), lane == 0u);
  let phrase = smoothstep(0.15, 0.6, noise(t * 1.7, lane + 3u));
  let syllable = noise(t * 7.0, lane + 21u);
  return 0.03 + share * (0.45 + 0.55 * phrase) * (0.3 + 0.7 * syllable);
}

@fragment fn fs_main(@location(0) uv: vec2f) -> @location(0) vec4f {
  let px = params.scale;
  let p = uv * params.size;
  let lane = u32(floor(min(uv.y, 0.999) * 2.0));
  let lane_half = params.size.y * 0.25;
  let y = p.y - (f32(lane) * 2.0 + 1.0) * lane_half;
  let seed = lane * 31u + 7u;

  let head = params.size.x - 10.0 * px;
  let speed = 96.0 * px;
  let age = max(head - p.x, 0.0);
  let t = params.time + 40.0 - age / speed;

  let reach = (uv.x - params.pointer.x) * params.size.x / (50.0 * px);
  let touch = exp(-reach * reach) * params.focus;
  let fresh = exp(-age / (80.0 * px)) * params.energy;
  let raw = speech(t, lane);
  let voiced = smoothstep(0.05, 0.2, raw);
  let gain = mix(0.32, 1.0, params.energy);
  let taper = smoothstep(0.0, 14.0 * px, age);
  let shaped = raw * mix(1.0, 0.55 + 0.65 * grain(t * 96.0, seed), voiced) * gain * (1.0 + 0.25 * touch) * taper;
  let amp = max(0.6 * px, clamp(shaped, 0.0, 1.0) * lane_half * 0.92);
  let core = max(0.6 * px, amp * (0.35 + 0.35 * grain(t * 70.0, seed + 9u)));

  let color = select(params.system.rgb, params.mic.rgb, lane == 0u);
  let fade = smoothstep(0.0, 0.25, uv.x) * (1.0 - smoothstep(head - px, head + px, p.x));
  let strength = mix(0.55, 1.0, params.energy) * mix(0.55, 1.0, voiced);
  var result = wave(color, params.ink.rgb, y, amp, core, px, max(fresh, touch * 0.7), params.light) * strength * fade;
  result = over(result, aura(color, y, raw * gain * lane_half * 0.7, lane_half, max(fresh, touch * 0.7), params.light) * voiced * fade);

  let chunk = abs(fract(t * 0.5 + 0.5) - 0.5) * 2.0 * speed;
  let mark = (1.0 - smoothstep(0.0, 1.0 * px, chunk)) * 0.1 * fade;
  result = over(result, tint(params.ink.rgb, mark));

  let tip = length(vec2f(p.x - head, y));
  let dot_alpha = (1.0 - smoothstep(1.8 * px, 2.8 * px, tip)) * mix(0.4, 1.0, params.energy);
  let halo = exp(-tip / (4.0 * px)) * 0.5 * params.energy * (1.0 - smoothstep(6.0 * px, 10.0 * px, tip));
  return over(tint(color, max(dot_alpha, halo)), result);
}
