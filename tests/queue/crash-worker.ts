import { PostgresPrintQueue } from "../../src/queue/index.js";
import { worker } from "./vendor.js";

const queue = await PostgresPrintQueue.open({
  schema: process.env.TEST_SCHEMA,
  limits: { prodigi: { concurrency: 1, requestsPerHour: 36000000 } },
  monitorIntervalSeconds: 1, superviseIntervalSeconds: 1,
});
await worker(queue, Number(process.env.TEST_PORT), new Map(), true);
