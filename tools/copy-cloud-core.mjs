// Copies cloud-agent/core/*.js verbatim into www/cloud-core/ so the
// Capacitor-packaged builder can import the exact engine modules the
// Node tests exercise (single source of truth; drift is test-guarded).
// Run: node tools/copy-cloud-core.mjs
import { copyFileSync, mkdirSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const src = join(root, "cloud-agent/core");
const dst = join(root, "www/cloud-core");
mkdirSync(dst, { recursive: true });
const files = readdirSync(src).filter((f) => f.endsWith(".js")).sort();
for (const f of files) copyFileSync(join(src, f), join(dst, f));
console.log("copied " + files.length + " core modules to www/cloud-core/");
