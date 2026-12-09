/* Static build check: required files, i18n key parity, no network calls or obvious secrets in www. */
"use strict";
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const root = path.join(__dirname, "..");
let failed = false;
function need(rel) {
  const p = path.join(root, rel);
  if (!fs.existsSync(p)) {
    console.error("missing: " + rel);
    failed = true;
  }
}
[
  "package.json", "capacitor.config.json", "www/index.html", "www/css/app.css",
  "www/js/i18n.js", "www/js/domain.js", "www/js/state.js", "www/js/backup.js",
  "www/js/pdf.js", "www/js/ui.js", "www/js/main.js",
].forEach(need);

/* Play release readiness: single-source version, API 36+, bundleRelease workflow. */
need("android/version.properties");
need(".github/workflows/release.yml");
function readRel(rel) {
  try { return fs.readFileSync(path.join(root, rel), "utf8"); } catch (e) { return ""; }
}
const versionProps = readRel("android/version.properties");
if (!/^VERSION_CODE=\d+\s*$/m.test(versionProps)) { console.error("version.properties missing VERSION_CODE"); failed = true; }
if (!/^VERSION_NAME=\S+\s*$/m.test(versionProps)) { console.error("version.properties missing VERSION_NAME"); failed = true; }
const gradleVars = readRel("android/variables.gradle");
for (const key of ["compileSdkVersion", "targetSdkVersion"]) {
  const m = new RegExp(key + "\\s*=\\s*(\\d+)").exec(gradleVars);
  if (!m || Number(m[1]) < 36) { console.error(key + " must be >= 36 for Google Play (found: " + (m ? m[1] : "none") + ")"); failed = true; }
}
if (!/bundleRelease/.test(readRel(".github/workflows/release.yml"))) {
  console.error("release workflow must run bundleRelease"); failed = true;
}

/* Offline privacy claim: no INTERNET, no Auto Backup of local financial data. */
need("android/app/src/main/res/xml/data_extraction_rules.xml");
need("PRIVACY.md");
const manifest = readRel("android/app/src/main/AndroidManifest.xml");
if (/android\.permission\.INTERNET/.test(manifest)) {
  console.error("INTERNET permission present but app is fully offline"); failed = true;
}
if (!/android:dataExtractionRules="@xml\/data_extraction_rules"/.test(manifest)) {
  console.error("manifest must reference @xml/data_extraction_rules"); failed = true;
}
if (!/android:allowBackup="false"/.test(manifest)) {
  console.error('manifest must set android:allowBackup="false" (local-only data)'); failed = true;
}

/* UX/accessibility: visible focus, >=44px small targets, labelled controls, safe areas. */
const css = readRel("www/css/app.css");
if (!css.includes(":focus-visible")) { console.error("CSS must define :focus-visible styles"); failed = true; }
for (const sel of [".chip", ".btn.small"]) {
  const m = new RegExp(sel.replace(".", "\\.") + "\\{[^}]*min-height:\\s*(\\d+)px").exec(css);
  if (!m || Number(m[1]) < 44) { console.error(sel + " min-height must be >= 44px (touch target)"); failed = true; }
}
if (!css.includes("env(safe-area-inset-top)")) { console.error("CSS must respect safe-area-inset-top (edge-to-edge)"); failed = true; }
const uiCode = readRel("www/js/ui.js");
if (!/data-action=\\"remove-item\\" aria-label=/.test(uiCode)) { console.error("remove-item icon button needs aria-label"); failed = true; }
if (!/name=\\"q\\"[^>]*aria-label=/.test(uiCode)) { console.error("search input needs aria-label"); failed = true; }
if (!/setAttribute\("role", "alert"\)/.test(readRel("www/js/main.js"))) { console.error("form errors must set role=alert"); failed = true; }

const i18nCode = fs.readFileSync(path.join(root, "www/js/i18n.js"), "utf8");
vm.runInThisContext(i18nCode, { filename: "www/js/i18n.js" });
const ar = Object.keys(globalThis.T.ar).sort();
const en = Object.keys(globalThis.T.en).sort();
if (JSON.stringify(ar) !== JSON.stringify(en)) {
  console.error("i18n key mismatch ar/en");
  failed = true;
}

const jsDir = path.join(root, "www/js");
for (const f of fs.readdirSync(jsDir)) {
  if (!f.endsWith(".js")) continue;
  const code = fs.readFileSync(path.join(jsDir, f), "utf8");
  if (/https?:\/\//.test(code)) {
    console.error("network URL found in " + f + " (app must be fully offline)");
    failed = true;
  }
  if (/api[_-]?key\s*[:=]/i.test(code) || /secret\s*[:=]/i.test(code)) {
    console.error("possible secret literal in " + f);
    failed = true;
  }
}

if (failed) process.exit(1);
console.log("build-check ok: " + ar.length + " i18n keys, offline, no secret literals");
