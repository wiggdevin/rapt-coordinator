// Vitest's JSON reporter reports it.fails as passed. Keep the same file and
// assertion order so repeated titles never hide or misattribute a known defect.
import { writeFileSync } from "node:fs";

export default class KnownFailures {
  onTestRunEnd(modules) {
    const files = modules.map(module => {
      const tests = [...module.children.allTests()];
      const failures = tests.flatMap((test, index) =>
        test.options.fails ? [{ index, name: test.fullName }] : []);
      return { file: module.moduleId, count: tests.length, failures };
    });
    writeFileSync(process.env.RAPT_FAILURES_FILE, JSON.stringify({ files }), { flag: "wx" });
  }
}
