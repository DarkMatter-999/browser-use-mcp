import { createHash, generateKeyPairSync } from "node:crypto";

/** Chromium extension id: sha256 of the DER public key, first 16 bytes, hex digits mapped 0-f to a-p. */
export function extensionIdFromPublicKey(der: Uint8Array): string {
  const digest = createHash("sha256").update(der).digest().subarray(0, 16);
  let id = "";
  for (const byte of digest) {
    id += String.fromCharCode(97 + (byte >> 4)) + String.fromCharCode(97 + (byte & 0x0f));
  }
  return id;
}

export interface ExtensionKey {
  publicKeyBase64: string;
  id: string;
}

/** A fresh RSA key whose public half goes into the manifest `key` field to pin the extension id. */
export function generateExtensionKey(): ExtensionKey {
  const { publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const der = publicKey.export({ type: "spki", format: "der" });
  return { publicKeyBase64: der.toString("base64"), id: extensionIdFromPublicKey(der) };
}
