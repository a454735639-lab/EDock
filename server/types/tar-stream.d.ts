declare module 'tar-stream' {
  import type { Readable, Writable } from 'node:stream';

  interface PackEntryHeader {
    name: string;
    size?: number;
    mode?: number;
    type?: string;
  }

  interface Pack extends Readable {
    entry(header: PackEntryHeader, buffer?: string | Buffer): Writable;
    finalize(): void;
  }

  const tarModule: {
    pack(options?: Record<string, unknown>): Pack;
  };

  export = tarModule;
}
