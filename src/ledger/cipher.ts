import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { PayloadDecryptionError } from "./errors.js";

export interface PayloadContext {
  op_id: string;
  op_type: string;
  epoch: number;
}

export interface PayloadCipher {
  encrypt(plaintext: string, context: PayloadContext): string;
  decrypt(ciphertext: string, context: PayloadContext): string;
}

function aad({ op_id, op_type, epoch }: PayloadContext, kid: string) {
  return Buffer.from(JSON.stringify([kid, op_id, op_type, epoch]));
}

export class AesGcmPayloadCipher implements PayloadCipher {
  readonly #keys = new Map<string, Buffer>();
  readonly #active: string;

  constructor(keys: Buffer | ReadonlyMap<string, Buffer>, active = "default") {
    this.#active = active;
    for (const [kid, key] of Buffer.isBuffer(keys) ? new Map([[active, keys]]) : keys) {
      if (!kid || key.length !== 32) throw new Error("Payload cipher requires a 32-byte key and key label");
      this.#keys.set(kid, Buffer.from(key));
    }
    if (!this.#keys.has(active)) throw new Error("Missing active payload key");
  }

  encrypt(plaintext: string, context: PayloadContext): string {
    const kid = this.#active;
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.#keys.get(kid)!, iv, { authTagLength: 16 });
    cipher.setAAD(aad(context, kid));
    const ct = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
    return JSON.stringify({
      alg: "aes-256-gcm", kid, iv: iv.toString("base64"),
      tag: cipher.getAuthTag().toString("base64"), ct: ct.toString("base64"),
    });
  }

  decrypt(ciphertext: string, context: PayloadContext): string {
    try {
      const { alg, kid, iv, tag, ct } = JSON.parse(ciphertext);
      const key = this.#keys.get(kid);
      if (!key || alg !== "aes-256-gcm" || [iv, tag, ct].some((v) => typeof v !== "string")) throw new Error();
      const nonce = Buffer.from(iv, "base64");
      const auth = Buffer.from(tag, "base64");
      if (nonce.length !== 12 || auth.length !== 16) throw new Error();
      const decipher = createDecipheriv("aes-256-gcm", key, nonce, { authTagLength: 16 });
      decipher.setAAD(aad(context, kid));
      decipher.setAuthTag(auth);
      return Buffer.concat([decipher.update(ct, "base64"), decipher.final()]).toString("utf8");
    } catch {
      throw new PayloadDecryptionError();
    }
  }
}

export class PlaintextTestCipher implements PayloadCipher {
  encrypt(plaintext: string) { return plaintext; }
  decrypt(ciphertext: string) {
    if (JSON.parse(ciphertext)?.alg === "aes-256-gcm") throw new PayloadDecryptionError();
    return ciphertext;
  }
}
