import { readFileSync } from "node:fs";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import { fileURLToPath } from "node:url";

// Published @asterism-app/* packages export raw TypeScript sources for asterism-plugin-build.
// Node's built-in type stripping rejects .ts files under node_modules/, so plugin unit tests
// that import runtime helpers from @asterism-app/* strip types for those packages here.
registerHooks({
  load(url, context, nextLoad) {
    if (url.startsWith("file:") && url.endsWith(".ts") && url.includes("/node_modules/@asterism-app/")) {
      const source = readFileSync(fileURLToPath(url), "utf8");
      return {
        format: "module",
        source: stripTypeScriptTypes(source),
        shortCircuit: true,
      };
    }
    return nextLoad(url, context);
  },
});
