import { createHash } from "node:crypto";
import { strToU8, zipSync } from "fflate";

function varint(value: number): number[] {
  const bytes: number[] = [];
  let rest = value;
  while (rest >= 0x80) {
    bytes.push((rest % 0x80) | 0x80);
    rest = Math.floor(rest / 0x80);
  }
  bytes.push(rest);
  return bytes;
}

function field(number: number, payload: Uint8Array): Uint8Array {
  const head = varint(number * 8 + 2);
  const out = new Uint8Array(head.length + varint(payload.length).length + payload.length);
  out.set(head, 0);
  out.set(varint(payload.length), head.length);
  out.set(payload, head.length + varint(payload.length).length);
  return out;
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

export interface BuildCrx3Options {
  files: Record<string, string>;
  publicKeyDer: Uint8Array;
  /** Override the signed `crx_id` (defaults to the first 16 bytes of sha256(publicKeyDer)). */
  crxId?: Uint8Array;
  /** Extra unknown header field of this many zero bytes (to exercise the header size cap). */
  padHeader?: number;
  /** Raw bytes appended to the header after the valid fields. */
  headerTrailer?: Uint8Array;
}

/** A structurally valid CRX3 container. The signature is a placeholder: the parser never verifies it. */
export function buildCrx3(options: BuildCrx3Options): Uint8Array {
  const zip = zipSync(
    Object.fromEntries(Object.entries(options.files).map(([name, text]) => [name, strToU8(text)])),
  );
  const crxId =
    options.crxId ??
    new Uint8Array(createHash("sha256").update(options.publicKeyDer).digest().subarray(0, 16));
  const proof = concat([field(1, options.publicKeyDer), field(2, new Uint8Array(8))]);
  const header = concat([
    field(2, proof),
    field(10000, field(1, crxId)),
    ...(options.padHeader ? [field(5, new Uint8Array(options.padHeader))] : []),
    ...(options.headerTrailer ? [options.headerTrailer] : []),
  ]);
  const prefix = new Uint8Array(12);
  prefix.set(strToU8("Cr24"), 0);
  new DataView(prefix.buffer).setUint32(4, 3, true);
  new DataView(prefix.buffer).setUint32(8, header.length, true);
  return concat([prefix, header, zip]);
}
