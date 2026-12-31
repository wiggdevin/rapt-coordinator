import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

it("keeps capacity manual, main-only and limited to the masked staging URL", () => {
  const workflow = readFileSync(".github/workflows/capacity.yml", "utf8");
  const masked = "EDGE_BASE_URL: ${{ secrets.EDGE_BASE_URL }}";
  expect(workflow.replace(masked, "")).not.toMatch(/\bsecrets\b/i);
  expect(workflow).toContain("on:\n  workflow_dispatch:");
  expect(workflow).toContain("permissions:\n  contents: read");
  const steps = workflow.split("    steps:\n").slice(1);
  expect(steps).toHaveLength(3);
  for (const job of steps) expect(job.startsWith('      - name: Require main\n        run: test "$GITHUB_REF" = refs/heads/main\n')).toBe(true);
  for (const job of ["orders", "edge"]) {
    expect(workflow).toContain(`  ${job}:\n    if: github.ref == 'refs/heads/main'\n`);
  }
  const edge = workflow.split("\n  edge:")[1]?.split("\n  aggregate:")[0];
  expect(edge).toContain("environment: staging");
  expect(edge).toContain(masked);
  expect(edge).toContain("RAPT_ENVIRONMENT: ${{ vars.RAPT_ENVIRONMENT }}");
  expect(edge).toContain('test "$RAPT_ENVIRONMENT" = staging');
});
