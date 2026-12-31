import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

it("keeps capacity manual, main-only and free of secret references", () => {
  const workflow = readFileSync(".github/workflows/capacity.yml", "utf8");
  expect(workflow).not.toMatch(/secrets\s*(?:\.|\[)/i);
  expect(workflow).toContain("on:\n  workflow_dispatch:");
  expect(workflow).toContain("permissions:\n  contents: read");
  const steps = workflow.split("    steps:\n").slice(1);
  expect(steps).toHaveLength(3);
  for (const job of steps) expect(job.startsWith('      - name: Require main\n        run: test "$GITHUB_REF" = refs/heads/main\n')).toBe(true);
  expect(workflow.match(/vars\.EDGE_BASE_URL/g)).toHaveLength(1);
  expect(workflow.split("\n  edge:")[1]?.split("\n  aggregate:")[0]).toContain("vars.EDGE_BASE_URL");
});
