import { PayloadDecryptionError, type PayloadCipher } from "../../src/ledger/wal.js";

export class PlaintextTestCipher implements PayloadCipher {
  encrypt(plaintext: string) { return plaintext; }
  decrypt(ciphertext: string) {
    try {
      if (JSON.parse(ciphertext)?.alg !== "aes-256-gcm") return ciphertext;
    } catch {}
    throw new PayloadDecryptionError();
  }
}
