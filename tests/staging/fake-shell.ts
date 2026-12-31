import type { IncomingMessage, ServerResponse } from "node:http";

export class FakeShell {
  target = "a";
  served = "a";
  pending = 0;
  delay = 2;
  failAfterPromote = false;
  calls = 0;
  conflicts = 0;
  refused: string[] = [];
  refusal = 403;
  missingInvalidToken?: string;
  staleReads = 0;
  failedReads = 0;
  failedPromotes = 0;
  alias: Record<string, unknown> | null = null;

  async handle(req: IncomingMessage, res: ServerResponse) {
    this.calls++;
    const url = new URL(req.url!, "http://localhost");
    const json = (value: unknown, code = 200) => res.writeHead(code).end(JSON.stringify(value));
    if (url.pathname === "/version.json") {
      const host = req.headers["x-fixture-host"];
      if (host !== "fixture.vercel.app") return res.writeHead(302).end();
      if (this.served === "b" && this.staleReads > 0) {
        this.staleReads--;
        return json({ drill: "shell", version: "a" });
      }
      return json({ drill: "shell", version: this.served });
    }
    if (url.searchParams.get("teamId") !== "team_fixture") return json({}, 403);
    if (req.method === "POST") {
      let body = "";
      for await (const chunk of req) body += chunk;
      if (req.headers["content-type"] !== "application/json" || body !== "{}") return json({}, 415);
    }
    if (req.headers["x-denied"]) {
      this.refused.push(req.method!);
      const invalidToken = req.method === this.missingInvalidToken ? undefined : true;
      return json({ error: { code: "forbidden", message: "Not authorized", invalidToken } },
        req.method === "POST" ? this.refusal : 403);
    }
    if (url.pathname === "/v9/projects/prj_fixture/domains") {
      return json({ domains: [{ verified: false }, { name: "fixture.vercel.app", verified: true }] });
    }
    if (url.pathname === "/v7/deployments" && url.searchParams.get("projectId") === "prj_fixture") {
      return json({ deployments: ["old", "prior", "olderB", "a", "b"].map((v, created) => ({
        meta: { shellVersion: v === "olderB" ? "b" : v.length === 1 ? v : undefined },
        projectId: "prj_fixture", uid: "dpl_" + v, created, readySubstate: "PROMOTED",
      })) });
    }
    if (url.pathname === "/v9/projects/prj_fixture" && url.searchParams.has("rollbackInfo")) {
      if (this.target === "b" && this.failedReads > 0) {
        this.failedReads--;
        return json({}, 503);
      }
      if (this.pending && !--this.pending) {
        this.alias!.jobStatus = "succeeded";
        this.served = this.target;
      }
      return json({
        id: "prj_fixture", targets: { production: { id: "dpl_" + this.target, alias: [] } },
        lastAliasRequest: this.alias, lastRollbackTarget: this.alias?.fromDeploymentId,
      });
    }
    const match = /^\/v(10|1)\/projects\/prj_fixture\/(promote|rollback)\/dpl_([ab])$/.exec(url.pathname);
    if (!match || req.method !== "POST") return json({}, 404);
    if (match[3] === "a" && this.failedPromotes > 0) {
      this.failedPromotes--;
      if (this.failedPromotes === Infinity) res.setHeader("x-fixture-timeout", "1");
      return json({}, 503);
    }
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
