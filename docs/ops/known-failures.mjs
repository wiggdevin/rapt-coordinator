// Vitest's JSON reporter reports it.fails as passed. Keep the same file and
// assertion order so repeated titles never hide or misattribute a known defect.
import { writeFileSync } from "node:fs";

export default class KnownFailures {
  onInit(vitest) {
    // A project can override the worker environment without changing the reporter process.
    this.plain = !process.env.NODE_OPTIONS && !process.execArgv.length && !vitest.config.diff &&
      !vitest.vite.config.configFile && vitest.projects.length === 1 &&
      vitest.projects.every(project =>
        project.isRootProject() && !project.vite.config.configFile &&
        project.config.environment === "node" &&
        !project.config.setupFiles.length && !project.config.globalSetup.length &&
        !Object.values(project.config.poolOptions ?? {}).some(opts => opts?.execArgv?.length) &&
        !Object.hasOwn(project.config.env ?? {}, "RAPT_LIVE_STAGING"));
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
