import { PgBoss } from "pg-boss";

// Separate OS process, deliberately never acknowledges the vendor call.
const boss = new PgBoss({
  connectionString: process.env.DATABASE_DIRECT_URL || process.env.DATABASE_URL,
  schema: process.argv[2],
});
await boss.start();
await boss.work("print_work", { includeMetadata: true }, async ([job]) => {
  process.send({ orderId: job.data.orderId, key: job.singletonKey });
  await new Promise(() => {});
});
