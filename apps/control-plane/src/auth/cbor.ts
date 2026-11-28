/**
 * Minimal CBOR (RFC 8949) decoder for WebAuthn attestation objects and COSE keys.
 * Supports unsigned/negative integers, byte and text strings (definite length only),
 * arrays, maps with integer or text keys, false/true/null/undefined and 32/64-bit floats.
 */
import { Schema } from "effect";

export type CborKey = number | string;
export type CborValue =
  | number
  | string
  | boolean
  | null
  | undefined
  | Uint8Array
  | ReadonlyArray<CborValue>
  | ReadonlyMap<CborKey, CborValue>;

export class CborError extends Schema.TaggedError<CborError>()("CborError", {
  message: Schema.String,
}) {}

const MAX_DEPTH = 16;
const textDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });

/** Decodes one item starting at `offset`. Returns the value and the offset just after it. */
export const decodeCborItem = (
  bytes: Uint8Array,
  offset = 0,
): { readonly value: CborValue; readonly end: number } => {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let pos = offset;

  const need = (n: number) => {
    if (pos + n > bytes.length) throw new CborError({ message: "unexpected end of input" });
  };

  const readArgument = (info: number): number => {
    if (info < 24) return info;
    switch (info) {
      case 24:
        need(1);
        return bytes[pos++]!;
      case 25:
        need(2);
        pos += 2;
        return view.getUint16(pos - 2);
      case 26:
        need(4);
        pos += 4;
        return view.getUint32(pos - 4);
      case 27: {
        need(8);
        const value = view.getBigUint64(pos);
        pos += 8;
        if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
          throw new CborError({ message: "integer too large" });
        }
        return Number(value);
      }
      default:
        throw new CborError({ message: `unsupported additional info ${info}` });
    }
  };

  const item = (depth: number): CborValue => {
    if (depth > MAX_DEPTH) throw new CborError({ message: "nesting too deep" });
    need(1);
    const initial = bytes[pos++]!;
    const major = initial >> 5;
    const info = initial & 0x1f;
    if (major === 7) {
      switch (info) {
        case 20:
          return false;
        case 21:
          return true;
        case 22:
          return null;
        case 23:
          return undefined;
        case 26:
          need(4);
          pos += 4;
          return view.getFloat32(pos - 4);
        case 27:
          need(8);
          pos += 8;
          return view.getFloat64(pos - 8);
        default:
          throw new CborError({ message: `unsupported simple value ${info}` });
      }
    }
    const argument = readArgument(info);
    switch (major) {
      case 0:
        return argument;
      case 1:
        return -1 - argument;
      case 2: {
        need(argument);
        pos += argument;
        return bytes.slice(pos - argument, pos);
      }
      case 3: {
        need(argument);
        pos += argument;
        try {
          return textDecoder.decode(bytes.subarray(pos - argument, pos));
        } catch {
          throw new CborError({ message: "invalid utf-8 in text string" });
        }
      }
      case 4: {
        const out: CborValue[] = [];
        for (let i = 0; i < argument; i++) out.push(item(depth + 1));
        return out;
      }
      case 5: {
        const out = new Map<CborKey, CborValue>();
        for (let i = 0; i < argument; i++) {
          const key = item(depth + 1);
          if (typeof key !== "number" && typeof key !== "string") {
            throw new CborError({ message: "unsupported map key type" });
          }
          if (out.has(key)) throw new CborError({ message: "duplicate map key" });
          out.set(key, item(depth + 1));
        }
        return out;
      }
      default:
        // Tags (major 6) are not used by WebAuthn attestation objects or COSE keys.
        throw new CborError({ message: `unsupported major type ${major}` });
    }
  };

  const value = item(0);
  return { value, end: pos };
};

/** Decodes exactly one item spanning the whole input. */
export const decodeCbor = (bytes: Uint8Array): CborValue => {
  const { value, end } = decodeCborItem(bytes);
  if (end !== bytes.length) throw new CborError({ message: "trailing bytes after CBOR item" });
  return value;
};

export const isCborMap = (value: CborValue): value is ReadonlyMap<CborKey, CborValue> =>
  value instanceof Map;
