declare module "*.wgsl" {
  import type { ShaderSource } from "@vgpu/wgsl";
  const source: ShaderSource;
  export default source;
}

declare module "*.tla" {
  const source: string;
  export default source;
}
