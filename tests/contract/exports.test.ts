import { execFile } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import ts from "typescript";
import { expect, it } from "vitest";
import pkg from "../../package.json" with { type: "json" };

const run = promisify(execFile);
const readme = readFileSync("docs/contract/README.md", "utf8");
const sections = readme.split("## Package exports\n")[1]!.split("\n### ").slice(1);
const names = (text: string) => [...text.matchAll(/`([^`]+)`/g)].map(match => match[1]!);
const documented = Object.fromEntries(sections.map(section => {
  const [title, body] = section.split("\nRuntime\n");
  const [runtime, types] = body!.split("\nType-only\n");
  return [names(title!)[0]!, { runtime: names(runtime!), types: names(types!) }];
}));

it("matches every documented export and provisional schema tag to a clean build", async () => {
  const cwd = mkdtempSync(resolve("node_modules/.contract-"));
  try {
    copyFileSync("package.json", join(cwd, "package.json"));
    await run(process.execPath, ["node_modules/typescript/bin/tsc", "--outDir", join(cwd, "dist")]);
    const entries = Object.entries(pkg.exports).map(([path, js]) => ({
      path, declaration: join(cwd, js.replace(/\.js$/, ".d.ts")),
    }));
    const program = ts.createProgram(entries.map(entry => entry.declaration), { module: ts.ModuleKind.NodeNext });
    const checker = program.getTypeChecker();
    expect(Object.keys(documented).sort()).toEqual(Object.keys(pkg.exports).sort());
    for (const { path, declaration } of entries) {
      const source = program.getSourceFile(declaration)!;
      const symbols = checker.getExportsOfModule(checker.getSymbolAtLocation(source)!);
      const specifier = pkg.name + path.slice(1);
      const { stdout } = await run(process.execPath, ["--input-type=module", "-e",
        "console.log(JSON.stringify(Object.keys(await import(process.argv[1]))))", specifier], { cwd });
      const runtime: string[] = JSON.parse(stdout);
      const docs = path === "." ? [documented["./contract"]!, documented[path]!] : [documented[path]!];
      expect(runtime.sort(), path).toEqual(docs.flatMap(entry => entry.runtime).sort());
      const declared = symbols.map(symbol => symbol.name).sort();
      expect(declared, path).toEqual([...runtime, ...docs.flatMap(entry => entry.types)].sort());
      if (path === "./contract/provisional") {
        for (const symbol of symbols.filter(symbol => symbol.name.endsWith("Schema"))) {
          expect(symbol.getJsDocTags(checker).map(tag => tag.name), symbol.name).toContain("provisional");
        }
      }
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}, 30000);
