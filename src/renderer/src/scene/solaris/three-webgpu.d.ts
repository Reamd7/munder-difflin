declare module 'three/webgpu' {
  import type * as THREE from 'three';
  export * from 'three';

  export class WebGPURenderer {
    domElement: HTMLCanvasElement;
    shadowMap: { enabled: boolean; type: number; autoUpdate?: boolean; needsUpdate?: boolean };
    toneMapping: number;
    toneMappingExposure: number;
    outputColorSpace: string;
    backend?: { isWebGPUBackend?: boolean; isWebGLBackend?: boolean };
    info: { render: { calls: number; triangles: number } };
    constructor(params?: { antialias?: boolean; forceWebGL?: boolean; powerPreference?: string });
    init(): Promise<void>;
    setPixelRatio(value: number): void;
    setSize(width: number, height: number, updateStyle?: boolean): void;
    render(scene: THREE.Object3D, camera: THREE.Camera): void;
    dispose(): void;
  }

  export class MeshBasicNodeMaterial extends THREE.MeshBasicMaterial {
    colorNode: any;
    opacityNode: any;
    constructor(params?: THREE.MeshBasicMaterialParameters);
  }

  export class MeshStandardNodeMaterial extends THREE.MeshStandardMaterial {
    colorNode: any;
    roughnessNode: any;
    metalnessNode: any;
    emissiveNode: any;
    positionNode: any;
    constructor(params?: THREE.MeshStandardMaterialParameters);
  }

  export const positionWorld: any;
  export const normalWorld: any;
  export const cameraPosition: any;
  export const time: any;
  export function uniform(value: any): { value: any } & Record<string, any>;
  export function color(value: any): any;
  export function vec2(x: any, y?: any): any;
  export function vec3(x: any, y?: any, z?: any): any;
  export function float(x: any): any;
  export function mix(a: any, b: any, t: any): any;
  export function smoothstep(e0: any, e1: any, x: any): any;
  export function clamp(x: any, min: any, max: any): any;
  export function normalize(v: any): any;
  export function length(v: any): any;
  export function sin(x: any): any;
  export function cos(x: any): any;
  export function abs(x: any): any;
  export function max(a: any, b: any): any;
  export function min(a: any, b: any): any;
  export function pow(a: any, b: any): any;
  export function dot(a: any, b: any): any;
  export function reflect(i: any, n: any): any;
}
