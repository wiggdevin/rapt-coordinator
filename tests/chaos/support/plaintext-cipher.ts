import { PayloadDecryptionError, type PayloadCipher } from "../../../src/ledger/wal.js";

/** Deterministic cipher for drills. Kept here so the harness does not depend on where src or tests/storage define theirs. */
export class PlaintextTestCipher implements PayloadCipher {
  encrypt(plaintext: string): string {
    return plaintext;
  }

  decrypt(ciphertext: string): string {
    try {
      if (JSON.parse(ciphertext)?.alg !== "aes-256-gcm") return ciphertext;
    } catch {
      // Not JSON, so not an encrypted envelope.
    }
    throw new PayloadDecryptionError();
  }
}
