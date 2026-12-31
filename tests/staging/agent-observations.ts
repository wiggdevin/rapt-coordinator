// Local role model only. No network, credentials or deployment proof writer.
// The print error below belongs to this fixture. A sandbox account boundary
// cannot stand in for an authenticated non-admin role in the same account.
const bucket = { operations: ["list", "get", "put"], denial: "AccessDenied" } as const;
export const model = {
  logA: bucket,
  witnessB: bucket,
  edge: bucket,
  vercel: { operations: ["project", "promote"], denial: "forbidden" },
  print: { operations: ["order"], denial: "fixture_role_denied" },
} as const;

export type Provider = keyof typeof model;
type Operation = typeof model[Provider]["operations"][number];
export type Observation = {
  provider: Provider;
  operation: Operation;
  role: "control" | "agent";
  principal: symbol;
  target: symbol;
  run: symbol;
  authenticated: boolean;
  status: number;
  code?: string;
  matched?: boolean;
};

export type Scope = {
  run: symbol;
  targets: Record<Provider, symbol>;
  control: symbol;
  agent: symbol;
};

export function evaluateFixture(scope: Scope, observations: Observation[]) {
  if (scope.control === scope.agent) throw new Error("Distinct principals required");
  const counts = { logA: 0, witnessB: 0, edge: 0, vercel: 0, print: 0 };
  const consumed = new Set<Observation>();
  for (const provider of Object.keys(model) as Provider[]) {
    const { operations, denial } = model[provider];
    for (const operation of operations) {
      for (const role of ["control", "agent"] as const) {
        if (role === "control" && operation === "promote") continue;
        const matches = observations.filter(item => item.provider === provider &&
          item.operation === operation && item.role === role);
        const item = matches[0];
        // Never include an observed code, identity, response or resource in errors.
        if (!item || matches.length !== 1 || item.target !== scope.targets[provider] ||
            item.run !== scope.run || item.principal !== scope[role] || item.authenticated !== true) {
          throw new Error(provider + " missing or mismatched observation");
        }
        if (role === "control") {
          if (item.status !== 200 || item.matched !== true) throw new Error(provider + " control failed");
        } else {
          if (item.status >= 200 && item.status < 300) throw new Error(provider + " allowed agent");
          if (![401, 403].includes(item.status) || item.code !== denial) {
            throw new Error(provider + " inconclusive refusal");
          }
        }
        consumed.add(item);
        counts[provider]++;
      }
    }
  }
  if (consumed.size !== observations.length) throw new Error("Unexpected observations");
  return {
    simulated: true, deployment_gate: false, counts,
    checks: {
      agent_denied_log_a: true, agent_denied_witness_b: true, agent_denied_vercel: true,
      agent_denied_print: true, agent_denied_edge: true, authorized_controls_passed: true,
    },
  };
}
