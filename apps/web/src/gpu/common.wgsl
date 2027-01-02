export struct Params {
  size: vec2f,
  pointer: vec2f,
  time: f32,
  energy: f32,
  focus: f32,
  progress: f32,
  mic: vec4f,
  system: vec4f,
  glow: vec4f,
  ink: vec4f,
  clear: vec4f,
  scale: f32,
  light: f32,
}

export fn hash(n: u32) -> f32 {
  var x = n * 747796405u + 2891336453u;
  x = ((x >> ((x >> 28u) + 4u)) ^ x) * 277803737u;
  x = (x >> 22u) ^ x;
  return f32(x) / 4294967295.0;
}

export fn noise(x: f32, seed: u32) -> f32 {
  let i = floor(x);
  let f = x - i;
  let k = u32(i32(i) + 65536) + seed * 7919u;
  let u = f * f * (3.0 - 2.0 * f);
  return mix(hash(k), hash(k + 1u), u);
}

export fn over(top: vec4f, under: vec4f) -> vec4f {
  return top + under * (1.0 - top.a);
}

export fn tint(color: vec3f, alpha: f32) -> vec4f {
  let a = clamp(alpha, 0.0, 1.0);
  return vec4f(color * a, a);
}

export fn wave(color: vec3f, ink: vec3f, y: f32, amp: f32, core: f32, px: f32, heat: f32, light: f32) -> vec4f {
  let d = abs(y) - amp;
  let body = 1.0 - smoothstep(-0.7 * px, 0.7 * px, d);
  let inner = 1.0 - smoothstep(-0.8 * px, 0.8 * px, abs(y) - core);
  let rim = 1.0 - smoothstep(0.0, 1.3 * px, abs(d + 0.5 * px));
  let shine = mix(color, ink, (0.32 * heat + 0.16 * inner) * (1.0 - light * 0.7));
  let alpha = max(body * mix(0.5, 0.62, light), max(inner * 0.95, rim * 0.85));
  return tint(shine, alpha);
}

export fn grain(x: f32, seed: u32) -> f32 {
  return 0.65 * noise(x * 0.38, seed) + 0.35 * noise(x * 0.95, seed + 17u);
}

export fn aura(color: vec3f, y: f32, amp: f32, lane_half: f32, heat: f32, light: f32) -> vec4f {
  let spread = amp + lane_half * 0.3;
  let glow = exp(-(y * y) / (spread * spread));
  let edge = 1.0 - smoothstep(0.55, 1.0, abs(y) / lane_half);
  return tint(color, glow * edge * (0.1 + 0.28 * heat) * mix(1.0, 0.6, light));
}

export fn clearance(p: vec2f, clear: vec4f) -> f32 {
  let q = abs(p - clear.xy) - clear.zw - vec2f(8.0);
  let d = length(max(q, vec2f(0.0))) + min(max(q.x, q.y), 0.0);
  return smoothstep(0.0, 170.0, d);
}

export fn room(size: vec2f, clear: vec4f) -> f32 {
  return smoothstep(60.0, 260.0, size.x * 0.5 - clear.z);
}

export fn reach(size: vec2f, clear: vec4f) -> f32 {
  return mix(size.x * 0.75, clamp(size.x * 0.5 - clear.z + 110.0, 170.0, 820.0), room(size, clear));
}

export fn ribbon(u: f32, side: f32, time: f32, energy: f32, clear: vec4f, space: f32) -> vec2f {
  let drift = time * 0.3 + side * 1.7;
  let base = clear.y + clear.w * mix(1.0 - side * 0.06, 0.25 - side * 0.3, space) + (1.0 - space) * 70.0;
  let centre = base + 44.0 * sin(u * 4.2 - drift) * (1.0 - u * 0.7) + 12.0 * sin(u * 8.0 + drift * 1.3);
  let pulse = 0.8 + 0.2 * sin(u * 10.0 - time * (1.0 + energy * 2.5) + side);
  let swell = (0.4 + 0.6 * sin(clamp(u, 0.0, 1.0) * 3.14159)) * (1.0 - smoothstep(0.5, 1.0, u));
  return vec2f(centre, (62.0 + 56.0 * energy) * swell * pulse * mix(0.6, 1.0, space));
}
