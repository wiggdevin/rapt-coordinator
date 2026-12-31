import { writeFile } from "node:fs/promises";

function part(raw, key) {
  try {
    const data = JSON.parse(raw)[key];
    if (typeof data.passed === "boolean" && typeof data.simulated === "boolean") return data;
  } catch { /* Missing job output is a failed measurement. */ }
  return { passed: false, simulated: true, errors: 1 };
}

const orders = part(process.env.ORDERS_REPORT, "orders");
const edge = part(process.env.EDGE_REPORT, "edge");
const result = {
  sustained_1500_per_hour: false,
  orders, edge, passed: orders.passed && !orders.smoke && edge.passed && !edge.simulated &&
    edge.completed >= 100_000 && edge.throttled === 0,
  limitations: ["deployed_webhook_ingress", "production_database_pool", "worldwide_player_latency",
    "real_print_vendor", "media_read", "signature_verification"],
};
await writeFile(process.argv[2], JSON.stringify(result, (key, value) => {
  if (typeof value === "string" && !result.limitations.includes(value)) throw Error("Invalid metric");
  return value;
}) + "\n");
if (!result.passed) process.exitCode = 1;
