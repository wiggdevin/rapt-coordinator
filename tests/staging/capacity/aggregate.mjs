import { writeFile } from "node:fs/promises";

function part(raw, key, simulated) {
  try {
    const data = JSON.parse(raw)[key];
    if (typeof data.passed === "boolean" && data.simulated === simulated) return data;
  } catch { /* Missing job output is a failed measurement. */ }
  return { passed: false, simulated, errors: 1 };
}

const orders = part(process.env.ORDERS_REPORT, "orders", true);
const edge = part(process.env.EDGE_REPORT, "edge", false);
const result = {
  orders, edge, passed: orders.passed && edge.passed,
  limitations: ["deployed_webhook_ingress", "production_database_pool", "worldwide_player_latency"],
};
await writeFile(process.argv[2], JSON.stringify(result, (key, value) => {
  if (typeof value === "string" && !result.limitations.includes(value)) throw Error("Invalid metric");
  return value;
}) + "\n");
if (!result.passed) process.exitCode = 1;
