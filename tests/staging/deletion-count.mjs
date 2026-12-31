// Only a delete that exits 1 with empty stdout can be retried. Keep its request counts across a retry
// without forwarding any request, response or connection settings.
import { writeSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";

const { Client } = createRequire(resolve("package.json"))("pg");
const query = Client.prototype.query;
Client.prototype.query = function (...args) {
  writeSync(3, "P");
  return query.apply(this, args);
};
const send = globalThis.fetch;
globalThis.fetch = (...args) => {
  writeSync(3, "A");
  return send(...args);
};
