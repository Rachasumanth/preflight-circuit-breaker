export function canonicalize(value: unknown): string;
export function sha256Hex(text: string): Promise<string>;
export const MEMO_PREFIX: string;
export function memoFor(hashHex: string): string;
export function sha256Bytes(bytes: Uint8Array): string;
