import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { endpoints } from "../src/lib/api/endpoints";
import { openApiDocument } from "../src/lib/api/openapi";

const target = new URL("../docs/openapi.json", import.meta.url);
const document = openApiDocument(endpoints);
const text = JSON.stringify(document, null, 2) + "\n";
const paths = `${Object.keys(document.paths).length} API paths`;
// --check compares only, for CI; it never writes.
if (process.argv.includes("--check")) {
  if ((await readFile(target, "utf8")) !== text) {
    console.error("docs/openapi.json is out of date. Run npm run api:spec.");
    process.exit(1);
  }
  console.log(`docs/openapi.json is up to date (${paths}).`);
} else {
  await writeFile(target, text);
  console.log(`Exported ${paths} to ${fileURLToPath(target)}.`);
}
