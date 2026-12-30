import { RecoveryFailClosedError } from "../ledger/wal.js";
import { VersionedWitnessStore, type WitnessVersion } from "../ledger/witness.js";
import { S3Client, StorageUnavailableError, type S3Options, type StorageRuntime } from "./s3.js";

function witnessKey(seq: number) {
  return `witness/${String(seq).padStart(20, "0")}.json`;
}

export class B2WitnessStore extends VersionedWitnessStore {
  private readonly client: S3Client;

  constructor(config: S3Options, runtime?: StorageRuntime) {
    super();
    this.client = new S3Client(config, runtime);
  }

  protected async readVersions() {
    const items = await this.client.list("witness/", true);
    const versions: WitnessVersion[] = [];
    for (const { key, versionId, deleted } of items) {
      if (deleted) throw new RecoveryFailClosedError("Witness B delete marker");
      const seq = Number(/^witness\/(\d{20})\.json$/.exec(key)?.[1]);
      if (!Number.isSafeInteger(seq) || !versionId || versionId === "null") {
        throw new RecoveryFailClosedError("Invalid Witness B version");
      }
      const { body, headers } = await this.client.request("GET", key, { query: { versionId } });
      if (headers.get("x-amz-version-id") !== versionId || headers.has("x-amz-delete-marker")) {
        throw new RecoveryFailClosedError("Missing or hidden Witness B version");
      }
      versions.push({ seq, id: versionId, body });
    }
    // A paginated listing is not a snapshot. Catch changes behind the cursor
    // while the pinned bodies were being fetched, even below an unchanged head.
    if (items.length) {
      const confirmed = await this.client.list("witness/", true);
      if (JSON.stringify(confirmed) !== JSON.stringify(items)) {
        throw new RecoveryFailClosedError("Witness B versions changed during verification");
      }
    }
    return versions;
  }

  protected async append(seq: number, body: string) {
    try {
      const { headers } = await this.client.request("PUT", witnessKey(seq), { body });
      const id = headers.get("x-amz-version-id");
      if (id && id !== "null") return id;
    } catch (error) {
      if (!(error instanceof StorageUnavailableError)) throw error;
      // A dropped response may hide a committed PUT. Check for a fork before
      // surfacing the uncertain outcome, and let the caller retry identical bytes.
      await this.getHistory();
      throw error;
    }
    await this.getHistory();
    throw new RecoveryFailClosedError("Witness B missing version ID");
  }
}
