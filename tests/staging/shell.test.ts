import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { shell, shellFixture } from "./shell.js";
import { started } from "./stores.js";

vi.mock("node:timers/promises", () => ({ setTimeout: vi.fn() }));

let target: string;
let delayed: boolean;
let failRead: boolean;
let posts: string[];
beforeEach(() => {
  target = "b";
  delayed = failRead = false;
  posts = [];
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(started);
  vi.mocked(sleep).mockImplementation(async ms => {
    vi.setSystemTime(Date.now() + Number(ms));
    if (delayed) {
      target = "a";
      delayed = false;
    }
  });
  vi.stubGlobal("fetch", async (request: Request) => {
    const path = new URL(request.url).pathname;
    if (path === "/v7/deployments") return Response.json({ deployments: ["a", "b"].map((shellVersion, created) =>
      ({ uid: "dpl_" + shellVersion, projectId: process.env.VERCEL_PROJECT_ID, meta: { shellVersion }, created })) });
    if (path.endsWith("/domains")) return Response.json({ domains: [{ name: "fixture.vercel.app", verified: true }] });
    if (path === "/version.json") return Response.json({ drill: "shell", version: target });
    if (request.method === "POST") {
      posts.push(path);
      if (path.includes("/rollback/")) {
        delayed = true;
        throw new Error("Lost response");
      }
      target = path.slice(-1);
      return new Response(null, { status: 201 });
    }
    if (failRead) {
      failRead = false;
      return new Response(null, { status: 503 });
    }
    return Response.json({ id: process.env.VERCEL_PROJECT_ID, targets: { production: { id: "dpl_" + target } } });
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.clearAllMocks();
});

it("refuses rollback in drill 01 before sending any POST", async () => {
  const { provider, project, token } = await shellFixture(shell);
  await expect(provider.rollback(project, "dpl_a", token)).rejects.toThrow();
  expect(posts).toEqual([]);
});

it("restores b when a lost rollback lands during the wait", async () => {
  const { provider, project, token, restore } = await shellFixture("drill-04-ops-offline-litmus");
  const failure = await provider.rollback(project, "dpl_a", token).catch(error => error);
  expect(failure.message).toBe("Lost response");
  expect(target).toBe("b");
  await expect(restore("b", failure)).rejects.toBe(failure);
  expect(sleep).toHaveBeenCalledExactlyOnceWith(10_000);
  expect(delayed).toBe(false);
  expect(posts[1]).toMatch(/\/promote\/dpl_b$/);
  expect(target).toBe("b");
});

it.each([false, true])("ends the wait by second 340 (failed read: %s)", async failed => {
  const { restore } = await shellFixture(shell);
  vi.setSystemTime(started + 339_000);
  failRead = failed;
  const error = new Error("Failed publication");
  if (failed) await expect(restore("b", error)).rejects.toBe(error);
  else await restore("b", error);
  expect(sleep).toHaveBeenCalledExactlyOnceWith(1000);
});

it("attempts direct restoration immediately after second 340", async () => {
  const { restore } = await shellFixture(shell);
  vi.setSystemTime(started + 351_000);
  failRead = true;
  await expect(restore("a")).rejects.toThrow();
  expect(sleep).not.toHaveBeenCalled();
  expect(target).toBe("a");
});
