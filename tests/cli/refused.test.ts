/** A command that tried to write and carried on: a bug that must not pass for a clean run. */
import { describe, expect, it, vi } from "vitest";
import type { ConditionalObjectStore } from "../../src/ledger/wal.js";
import { healthy, lease, SHELL, unknownCodes } from "./helpers.js";

/** While set, every read is preceded by a write whose refusal is caught. */
const bug = vi.hoisted(() => ({ writes: false }));

vi.mock("../../src/cli/readonly.js", async (original) => {
  const actual = await original<typeof import("../../src/cli/readonly.js")>();
  return {
    ...actual,
    readOnlyObjects: (store: ConditionalObjectStore, attempted: () => void): ConditionalObjectStore => {
      const view = actual.readOnlyObjects(store, attempted);
      return {
        ...view,
        get: async (key) => {
          if (bug.writes) await view.putIfAbsent(key, "x").catch(() => {});
          return view.get(key);
        },
      };
    },
  };
});

describe("a caught write", () => {
  it("is reported, and leaves freeze explain with no verdict to act on", async () => {
    const w = await healthy();
    w.set(SHELL, lease());
    expect((await w.run("freeze explain")).data.verdict).toBe("check_console");
    const before = JSON.stringify([...w.fake.r2]);
    bug.writes = true;
    try {
      const report = await w.run("freeze explain");
      expect(unknownCodes(report)).toEqual(["write_refused"]);
      expect(report.data.verdict).toBe("check_failed");
      expect(report.data.next).toBeUndefined();
      expect((await w.run("ledger verify")).status).toBe("unknown");
    } finally {
      bug.writes = false;
    }
    expect(JSON.stringify([...w.fake.r2])).toBe(before);
  });
});
