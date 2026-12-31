import type { IncomingMessage, ServerResponse } from "node:http";

export class FakeShell {
  target = "a";
  served = "a";
  pending = 0;
  delay = 2;
  failAfterPromote = false;
  calls = 0;
  conflicts = 0;
  alias: Record<string, unknown> | null = null;

  handle(req: IncomingMessage, res: ServerResponse) {
    this.calls++;
    const url = new URL(req.url!, "http://localhost");
    const json = (value: unknown, code = 200) => res.writeHead(code).end(JSON.stringify(value));
    if (url.pathname === "/version.json") {
      const host = req.headers["x-fixture-host"];
      const version = host === "fixture.vercel.app" ? this.served : String(host).split(".")[0];
      return json({ drill: "shell", version });
    }
    if (url.searchParams.get("teamId") !== "team_fixture") return json({}, 403);
    if (url.pathname === "/v7/deployments" && url.searchParams.get("projectId") === "prj_fixture") {
      return json({ deployments: ["a", "b"].map(v => ({
        projectId: "prj_fixture", uid: "dpl_" + v, url: v + ".vercel.app",
      })) });
    }
    if (url.pathname === "/v9/projects/prj_fixture" && url.searchParams.has("rollbackInfo")) {
      if (this.pending && !--this.pending) {
        this.alias!.jobStatus = "succeeded";
        this.served = this.target;
      }
      return json({
        id: "prj_fixture", targets: { production: { id: "dpl_" + this.target, alias: ["fixture.vercel.app"] } },
        lastAliasRequest: this.alias, lastRollbackTarget: this.alias?.fromDeploymentId,
      });
    }
    const match = /^\/v(10|1)\/projects\/prj_fixture\/(promote|rollback)\/dpl_([ab])$/.exec(url.pathname);
    if (!match || req.method !== "POST") return json({}, 404);
    if (this.target === match[3]) {
      if (match[2] === "rollback") return json({ error: { code: "unprocessable_entity" } }, 422);
      this.conflicts++;
      return json({ error: { code: "conflict" } }, 409);
    }
    this.alias = {
      requestedAt: Date.now(), type: match[2], jobStatus: "pending",
      fromDeploymentId: "dpl_" + this.target, toDeploymentId: "dpl_" + match[3],
    };
    this.pending = this.delay;
    this.target = match[3]!;
    if (this.failAfterPromote && this.target === "b") return res.writeHead(503).end();
    res.writeHead(201).end();
  }
}
