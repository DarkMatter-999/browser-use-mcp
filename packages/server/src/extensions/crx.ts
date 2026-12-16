import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { BrowserUseError } from "@browser-use/protocol";
import { unzipSync } from "fflate";
import { extensionIdFromPublicKey } from "./extension-id";

export interface ParsedCrx {
  zip: Uint8Array;
  publicKey: Uint8Array;
  id: string;
}

export interface ZipLimits {
  maxFiles: number;
  maxBytes: number;
}

const DEFAULT_LIMITS: ZipLimits = { maxFiles: 10_000, maxBytes: 200 * 1024 * 1024 };
const CRX_MAGIC = "Cr24";
const RSA_PROOF_FIELD = 2;
const ECDSA_PROOF_FIELD = 3;
const SIGNED_HEADER_FIELD = 10_000;

function invalid(message: string): BrowserUseError {
  return new BrowserUseError("INVALID_ARGUMENT", message, {
    hint: "Use an unpacked extension directory or a CRX3 file.",
  });
}

interface Field {
  number: number;
  bytes: Uint8Array;
}

/** Reads the length-delimited fields of a protobuf message; other wire types are skipped. */
function readFields(data: Uint8Array): Field[] {
  const fields: Field[] = [];
  let offset = 0;
  const varint = (): number => {
    let value = 0;
    let shift = 0;
    for (;;) {
      const byte = data[offset++];
      if (byte === undefined) throw invalid("The CRX header is truncated");
      value += (byte & 0x7f) * 2 ** shift;
      if ((byte & 0x80) === 0) return value;
      shift += 7;
      if (shift > 49) throw invalid("The CRX header is malformed");
    }
  };
  while (offset < data.length) {
    const tag = varint();
    const number = Math.floor(tag / 8);
    const wireType = tag % 8;
    if (wireType === 2) {
      const length = varint();
      if (offset + length > data.length) throw invalid("The CRX header is truncated");
      fields.push({ number, bytes: data.subarray(offset, offset + length) });
      offset += length;
    } else if (wireType === 0) {
      varint();
    } else if (wireType === 1) {
      offset += 8;
    } else if (wireType === 5) {
      offset += 4;
    } else {
      throw invalid("The CRX header is malformed");
    }
  }
  return fields;
}

/** Parses a CRX3 container. Signatures are not verified; the id comes from the signed header's `crx_id`. */
export function parseCrx3(bytes: Uint8Array): ParsedCrx {
  if (bytes.length < 12 || new TextDecoder().decode(bytes.subarray(0, 4)) !== CRX_MAGIC) {
    throw invalid("Not a CRX file (missing Cr24 header)");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = view.getUint32(4, true);
  if (version !== 3) throw invalid(`Unsupported CRX version ${version}; only CRX3 is supported`);
  const headerLength = view.getUint32(8, true);
  if (12 + headerLength > bytes.length) throw invalid("The CRX header is truncated");
  const header = readFields(bytes.subarray(12, 12 + headerLength));

  const keys: Uint8Array[] = [];
  let crxId: Uint8Array | undefined;
  for (const field of header) {
    if (field.number === RSA_PROOF_FIELD || field.number === ECDSA_PROOF_FIELD) {
      const key = readFields(field.bytes).find((inner) => inner.number === 1);
      if (key) keys.push(key.bytes);
    } else if (field.number === SIGNED_HEADER_FIELD) {
      crxId = readFields(field.bytes).find((inner) => inner.number === 1)?.bytes;
    }
  }
  if (!crxId) throw invalid("The CRX header has no signed extension id");
  for (const key of keys) {
    const digest = createHash("sha256").update(key).digest().subarray(0, 16);
    if (Buffer.from(crxId).equals(digest)) {
      return {
        zip: bytes.subarray(12 + headerLength),
        publicKey: key,
        id: extensionIdFromPublicKey(key),
      };
    }
  }
  throw invalid("The CRX header contains no public key matching its extension id");
}

function unsafeEntry(name: string): boolean {
  return (
    name.startsWith("/") ||
    name.includes("\\") ||
    name.split("/").some((segment) => segment === "..")
  );
}

/** Extracts a zip into `destDir`. Limits and path safety are enforced before anything is written. */
export async function extractZip(
  zip: Uint8Array,
  destDir: string,
  limits: ZipLimits = DEFAULT_LIMITS,
): Promise<void> {
  let files = 0;
  let bytes = 0;
  let entries: Record<string, Uint8Array>;
  try {
    entries = unzipSync(zip, {
      filter: (file) => {
        if (unsafeEntry(file.name)) throw invalid(`Unsafe path in archive: ${file.name}`);
        if (file.name.endsWith("/")) return false;
        files += 1;
        bytes += file.originalSize;
        if (files > limits.maxFiles) throw invalid("The archive has too many files");
        if (bytes > limits.maxBytes) throw invalid("The archive is too large when unpacked");
        return true;
      },
    });
  } catch (error) {
    if (error instanceof BrowserUseError) throw error;
    throw invalid("The archive is corrupt");
  }
  for (const [name, data] of Object.entries(entries)) {
    const target = join(destDir, ...name.split("/"));
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, data);
  }
}
