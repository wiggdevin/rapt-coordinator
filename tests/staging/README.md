# Drill 09 local checks

Run `node_modules/.bin/vitest run tests/staging/agent-isolation.test.ts`.
This models separate roles in memory. It makes no external requests, has
no provider credentials and cannot supply deployment proof. The provider
runner leaves 09 missing.

The `preflight-agent` guard checks the six `AGENT_` settings against their
corresponding control settings, requires separate staging buckets for the
log and edge, and requires a sandbox order identifier. Passing the guard
only establishes that inputs are present and distinct. The artifact scan
covers both sets of settings and the sandbox order identifier.

The model requires authenticated, distinct principals, matching targets,
successful controls and an explicit permission denial for each operation
in the same run. A missing resource, expired key, transport error or server
failure is inconclusive. A project hidden behind a 404 stays inconclusive
even if the control sees it. The print fixture models a role inside an
account. A separate account's key cannot establish that role boundary.
