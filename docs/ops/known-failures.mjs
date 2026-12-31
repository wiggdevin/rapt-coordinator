// Vitest's JSON reporter reports it.fails as passed. Keep the same file and
// assertion order so repeated titles never hide or misattribute a known defect.
import { writeFileSync } from "node:fs";

export default class KnownFailures {
  onInit(vitest) {
    // A project can override the worker environment without changing the reporter process.
    this.plain = !vitest.vite.config.configFile && vitest.projects.every(project =>
      !project.vite.config.configFile && !Object.hasOwn(project.config.env ?? {}, "RAPT_LIVE_STAGING"));
  }

  onTestRunEnd(modules, unhandledErrors) {
    const files = modules.map(module => {
      const tests = [...module.children.allTests()];
      const failures = tests.flatMap((test, index) =>
        test.options.fails ? [{ index, name: test.fullName }] : []);
      const retried = tests.flatMap((test, index) =>
        test.diagnostic()?.retryCount > 0 ? [{ index, name: test.fullName }] : []);
      return { file: module.moduleId, count: tests.length, failures, retried };
    });
    const report = { files, unhandled_errors: unhandledErrors.length, staging: this.plain && process.env.RAPT_LIVE_STAGING === "1" };
    writeFileSync(process.env.RAPT_FAILURES_FILE, JSON.stringify(report), { flag: "wx" });
  }
}
