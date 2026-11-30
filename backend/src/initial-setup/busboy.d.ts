declare module 'busboy' {
  import type { Readable, Writable } from 'node:stream';

  interface SetupBusboyOptions {
    headers: { 'content-type': string };
    strictSetupUtf8: true;
    highWaterMark: number;
    fileHwm: number;
    limits: { fileSize: number; fieldSize: number; parts: number; files: number; fields: number };
  }

  interface MultipartParser extends Writable {
    on(event: 'field', listener: (name: string, value: string, info: { valueTruncated: boolean }) => void): this;
    on(event: 'file', listener: (name: string, stream: Readable & { truncated: boolean }) => void): this;
    on(event: 'fieldsLimit' | 'filesLimit' | 'partsLimit', listener: () => void): this;
    on(event: string, listener: (...args: never[]) => void): this;
  }

  export default function createBusboy(options: SetupBusboyOptions): MultipartParser;
}
