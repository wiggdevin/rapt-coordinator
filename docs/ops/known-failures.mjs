// Vitest's JSON reporter reports it.fails as passed. Keep the same file and
// assertion order so repeated titles never hide or misattribute a known defect.
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

function stagingError(vitest) {
  if (process.env.RAPT_LIVE_STAGING !== "1") return "flag";
  const { reporters } = vitest.config;
  if (process.env.NODE_OPTIONS || process.execArgv.length || vitest.config.diff) return "node";
  // npm itself exports userconfig and globalconfig on ordinary npm run commands.
  if (process.env.npm_config_script_shell !== undefined) return "shell";
  if (reporters.length !== 2 || reporters[0][0] !== "json" ||
      reporters[1][0] !== fileURLToPath(import.meta.url)) return "reporters";
  if (vitest.vite.config.configFile || vitest.projects.length !== 1) return "project";
  const [project] = vitest.projects;
  const { pool, poolOptions, isolate, maxWorkers } = project.config;
  if (!["forks", "threads"].includes(pool) || !isolate || Number(maxWorkers) === 1 ||
      Object.values(poolOptions ?? {}).some(opts => opts?.isolate === false || opts?.singleFork || opts?.singleThread ||
        opts?.maxForks === 1 || opts?.maxThreads === 1)) return "pool";
  if (!project.isRootProject() || project.vite.config.configFile ||
      project.config.environment !== "node" || project.config.setupFiles.length || project.config.globalSetup.length ||
      Object.values(poolOptions ?? {}).some(opts => opts?.execArgv?.length) ||
      Object.hasOwn(project.config.env ?? {}, "RAPT_LIVE_STAGING")) return "project";
}

export default class KnownFailures {
  onInit(vitest) {
    this.vitest = vitest;
    this.initialError = stagingError(vitest);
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
    const finalError = stagingError(this.vitest);
    const staging_error = this.initialError ?? finalError;
    const report = { files, unhandled_errors: unhandledErrors.length, staging: !staging_error, staging_error };
    writeFileSync(process.env.RAPT_FAILURES_FILE, JSON.stringify(report), { flag: "wx" });
  }
}
