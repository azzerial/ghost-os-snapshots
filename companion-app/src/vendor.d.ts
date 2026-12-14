declare module "gifenc" {
  type RGB = [number, number, number] | number[];
  interface WriteFrameOptions {
    palette?: RGB[];
    delay?: number; // ms
    repeat?: number; // 0 = loop forever (first frame only)
    transparent?: boolean;
    transparentIndex?: number;
    dispose?: number;
  }
  interface Encoder {
    writeFrame(index: Uint8Array, width: number, height: number, opts?: WriteFrameOptions): void;
    finish(): void;
    bytes(): Uint8Array;
    bytesView(): Uint8Array;
    reset(): void;
  }
  export function GIFEncoder(opts?: { auto?: boolean; initialCapacity?: number }): Encoder;
}

declare module "@ffmpeg/core?url" {
  const url: string;
  export default url;
}
declare module "@ffmpeg/core/wasm?url" {
  const url: string;
  export default url;
}
