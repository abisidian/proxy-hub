/// <reference types="vite/client" />

declare module 'qrcode-generator' {
  interface QRCodeInstance {
    addData(data: string): void;
    make(): void;
    createSvgTag(opts?: { cellSize?: number; margin?: number; scalable?: boolean }): string;
  }

  function qrcode(typeNumber: number, errorCorrectionLevel: 'L' | 'M' | 'Q' | 'H'): QRCodeInstance;
  export default qrcode;
}
