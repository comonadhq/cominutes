import { Params, clearance, hash, over, reach, ribbon, room, tint } from "./common.wgsl";

@group(0) @binding(0) var<uniform> params: Params;

fn turn(p: vec2f, angle: f32) -> vec2f {
  let c = cos(angle);
  let s = sin(angle);
  return mat2x2f(c, -s, s, c) * p;
}

fn slab(p: vec2f, half_size: vec2f, radius: f32) -> f32 {
  let q = abs(p) - half_size + radius;
  return length(max(q, vec2f(0.0))) + min(max(q.x, q.y), 0.0) - radius;
}

fn pane(p: vec2f, centre: vec2f, half_size: vec2f, angle: f32, color: vec3f, weight: f32, blur: f32) -> vec4f {
  let q = turn(p - centre, angle);
  let radius = min(half_size.x, half_size.y) * 0.8;
  let d = slab(q, half_size, radius);
  if (d > 170.0) { return vec4f(0.0); }
  let inside = 1.0 - smoothstep(-blur, blur, d);
  let n = q / half_size;
  let lit = smoothstep(-0.2, 1.1, 0.5 + 0.5 * (n.x * 0.7 - n.y * 0.7));
  let drift = vec2f(0.5 * sin(params.time * 0.17 + angle * 3.0), 0.4 * cos(params.time * 0.13 + angle));
  let pool = exp(-dot(n - drift, n - drift) * 1.1);
  let bevel = exp(min(d, 0.0) / 40.0) * inside;
  let rim = exp(-abs(d + 1.0) / (0.9 + blur * 0.5)) * (0.1 + 0.9 * lit * lit);
  let sweep = n.x * 0.7 + n.y * 0.5 - 0.6 * sin(params.time * 0.12 + angle);
  let glint = exp(-sweep * sweep * 5.0) * inside;

  let cast_d = slab(q - vec2f(14.0, 40.0), half_size, radius);
  let shade = (1.0 - smoothstep(-40.0, 110.0, cast_d)) * (1.0 - inside);

  let light = params.light;
  var result = tint(color, shade * mix(0.2, 0.16, light));
  let fill = (0.05 + 0.24 * pool + 0.14 * bevel * (0.3 + lit) + 0.06 * glint) * inside;
  result = over(tint(color, fill * mix(1.0, 0.9, light)), result);
  let edge = mix(color, vec3f(1.0), 0.45 * (1.0 - light) * clearance(p, params.clear));
  result = over(tint(edge, rim * mix(0.55, 0.35, light) / (1.0 + blur * 0.12)), result);
  return result * weight;
}

fn strands(p: vec2f, size: vec2f, side: f32, color: vec3f, pull: f32) -> vec4f {
  let along = select(size.x - p.x, p.x, side > 0.0);
  let u = along / reach(size, params.clear);
  if (u > 1.0) { return vec4f(0.0); }
  let shape = ribbon(u, side, params.time, params.energy, params.clear, room(size, params.clear));
  let y = p.y - shape.x - pull;
  let width = max(shape.y, 1.0);
  if (abs(y) > width * 2.4 + 20.0) { return vec4f(0.0); }
  var lines = 0.0;
  let twist = u * 4.0 - params.time * 0.45 + side;
  for (var i = 0; i < 16; i++) {
    let k = f32(i) / 15.0 - 0.5;
    let offset = k * 1.7 * width * cos(twist + k * 1.6) + sin(u * 21.0 - params.time * 4.0 + k * 5.0) * width * 0.05 * params.energy;
    lines += (1.0 - smoothstep(0.15, 1.15, abs(y - offset))) * (0.26 + 0.26 * (0.5 - abs(k)));
  }
  let veil = exp(-(y * y) / (width * width * 0.8)) * 0.16;
  let fade = 1.0 - smoothstep(0.45, 1.0, u);
  let core = (1.0 - smoothstep(0.3, 1.6, abs(y - sin(u * 36.0 - params.time * 8.0) * width * 0.16 * params.energy))) * 0.45;
  let alpha = (min(lines, 0.8) + veil + core) * fade * mix(1.0, 0.8, params.light);
  return tint(color, alpha);
}

@fragment fn fs_main(@location(0) uv: vec2f) -> @location(0) vec4f {
  let size = params.size / params.scale;
  let p = uv * size;
  let t = params.time;
  let clear = params.clear;
  let away = p - params.pointer * size;
  let touch = exp(-dot(away, away) / 32000.0) * params.focus;
  let parallax = (params.pointer - 0.5) * params.focus * 22.0;
  let open = clearance(p, clear);

  let r = clamp(size.x * 0.2, 150.0, 360.0);
  let weight = mix(0.6, 1.0, room(size, clear));
  let floor_y = clear.y + clear.w;
  let left = vec2f(-r * 0.1 + 18.0 * sin(t * 0.11), clear.y - clear.w * 0.7 + 14.0 * cos(t * 0.13));
  let right = vec2f(size.x + r * 0.1 + 16.0 * cos(t * 0.1), clear.y + clear.w * 0.45 + 16.0 * sin(t * 0.12));

  var result = pane(p - parallax * 0.5, left + vec2f(r * 0.45, r * 0.8), vec2f(r * 0.85, r * 0.6), 0.25 + 0.05 * sin(t * 0.08), params.glow.rgb, 0.6 * weight, 14.0);
  result = over(pane(p - parallax * 1.3, left, vec2f(r * 1.15, r * 0.78), 0.6 + 0.06 * sin(t * 0.09), params.glow.rgb, weight, 1.0), result);
  result = over(pane(p - parallax * 0.6, right + vec2f(-r * 0.4, -r * 0.95), vec2f(r * 0.8, r * 0.58), -0.3 + 0.05 * cos(t * 0.07), params.system.rgb, 0.55 * weight, 14.0), result);
  result = over(pane(p - parallax * 1.4, right, vec2f(r * 1.1, r * 0.76), -0.62 + 0.06 * cos(t * 0.08), params.system.rgb, 0.95 * weight, 1.0), result);

  let under = (p - vec2f(size.x * 0.5, floor_y + 130.0)) / vec2f(max(size.x * 0.48, 420.0), 230.0);
  let bloom = exp(-dot(under, under) * 1.8) * (0.22 + 0.1 * params.energy);
  result = over(tint(mix(params.glow.rgb, params.system.rgb, smoothstep(-0.8, 0.8, under.x) * 0.6), bloom), result);

  let pull = -away.y * touch * 0.2;
  result = over(strands(p, size, 1.0, params.mic.rgb, pull), result);
  result = over(strands(p, size, -1.0, params.system.rgb, pull), result);
  result = over(tint(params.glow.rgb, touch * 0.1), result);

  let cell = vec2u(uv * params.size);
  result *= 0.94 + 0.12 * hash(cell.x + cell.y * 4099u);
  result *= mix(0.6, 1.0, open);
  let ceiling = mix(params.glow.a, 0.9, open);
  result *= min(result.a, ceiling) / max(result.a, 0.0001);
  let edge = 1.0 - smoothstep(size.y * 0.72, size.y, p.y);
  return result * edge * smoothstep(0.0, 90.0, p.y);
}
