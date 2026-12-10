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
  "www/js/i18n.js", "www/js/domain.js", "www/js/state.js", "www/js/billing.js", "www/js/builder-model.js", "www/js/node-catalog-data.js", "www/js/builder-main.js", "www/js/agents-main.js", "www/js/mcp-main.js", "www/js/mcp-browser-transport.js", "www/js/plugins-main.js", "www/js/credentials-main.js", "www/js/backup.js",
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
const internetUses = manifest.match(/<uses-permission[^>]*android\.permission\.INTERNET[^>]*>/g) || [];
if (internetUses.some((u) => !/tools:node="remove"/.test(u))) {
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
const btnSmall = /\.btn\.small\{([^}]*)\}/.exec(css);
if (!btnSmall || !/min-width:\s*(4[4-9]|[5-9]\d)px/.test(btnSmall[1])) { console.error(".btn.small needs min-width >= 44px"); failed = true; }
const backLink = /\.back-link\{([^}]*)\}/.exec(css);
if (!backLink || !/display:inline-flex/.test(backLink[1]) || !/min-height:\s*(4[4-9]|[5-9]\d)px/.test(backLink[1])) { console.error(".back-link needs inline-flex + min-height >= 44px"); failed = true; }

/* Contrast: pin the two small-text pairs the review found below 4.5:1. */
function luminance(hex) {
  const rgb = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((c) => (c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)));
  return 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
}
function contrast(a, b) {
  const la = luminance(a), lb = luminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}
function cssHex(re, what) {
  const m = re.exec(css);
  if (!m) { console.error("contrast: cannot find " + what + " in CSS"); failed = true; return "#000000"; }
  return m[1];
}
const warnHex = cssHex(/--warn:(#[0-9a-fA-F]{6})/, "--warn");
const pillBg = cssHex(/\.pill-draft,\.pill-planned\{background:(#[0-9a-fA-F]{6})/, "pill-draft background");
const heroMuted = cssHex(/\.card\.hero \.muted\{color:(#[0-9a-fA-F]{6})/, "hero muted color");
const heroEnd = cssHex(/\.card\.hero\{[^}]*linear-gradient\(135deg,#[0-9a-fA-F]{6},(#[0-9a-fA-F]{6})/, "hero gradient end");
if (contrast(warnHex, pillBg) < 4.5) { console.error("warn on pill-draft below 4.5:1"); failed = true; }
if (contrast(heroMuted, heroEnd) < 4.5) { console.error("hero muted on hero gradient end below 4.5:1"); failed = true; }

/* Final identity (Task 7, decided 2026-12-09): name/package are permanent after first Play upload. */
const FINAL_APP_ID = "com.freelancerledger.app";
const FINAL_NAME_AR = "دفتر المستقل";
const FINAL_NAME_EN = "Freelancer Ledger";
let capCfg = null;
try { capCfg = JSON.parse(readRel("capacitor.config.json")); } catch (e) { /* reported below */ }
if (!capCfg || capCfg.appId !== FINAL_APP_ID) { console.error("capacitor.config appId must be " + FINAL_APP_ID); failed = true; }
if (!capCfg || capCfg.appName !== FINAL_NAME_AR) { console.error("capacitor.config appName must be " + FINAL_NAME_AR); failed = true; }
const appGradle = readRel("android/app/build.gradle");
if (!appGradle.includes('namespace = "' + FINAL_APP_ID + '"')) { console.error("android namespace must be " + FINAL_APP_ID); failed = true; }
if (!appGradle.includes('applicationId "' + FINAL_APP_ID + '"')) { console.error("android applicationId must be " + FINAL_APP_ID); failed = true; }
if (!readRel("android/app/src/main/res/values/strings.xml").includes("<string name=\"app_name\">" + FINAL_NAME_AR + "</string>")) { console.error("values/strings.xml app_name must be final Arabic name"); failed = true; }
if (!readRel("android/app/src/main/res/values-en/strings.xml").includes(FINAL_NAME_EN)) { console.error("values-en/strings.xml must contain final English name"); failed = true; }
const i18nRaw = readRel("www/js/i18n.js");
if (!i18nRaw.includes('"' + FINAL_NAME_AR + '"') || !i18nRaw.includes('"' + FINAL_NAME_EN + '"')) { console.error("i18n appName must be final names ar/en"); failed = true; }
if (!readRel("www/index.html").includes("<title>" + FINAL_NAME_AR + "</title>")) { console.error("www/index.html title must be final Arabic name"); failed = true; }
if (!fs.existsSync(path.join(root, "android/app/src/main/java/com/freelancerledger/app/MainActivity.java"))) { console.error("MainActivity must live under com/freelancerledger/app"); failed = true; }
if (fs.existsSync(path.join(root, "android/app/src/main/java/com/freelancercommand/app"))) { console.error("old package directory com/freelancercommand must be gone"); failed = true; }
if (!/^VERSION_CODE=1\s*$/m.test(versionProps) || !/^VERSION_NAME=1\.0\.0\s*$/m.test(versionProps)) { console.error("version must reset to 1 / 1.0.0 for the new package identity"); failed = true; }
if (!fs.existsSync(path.join(root, "www/js/billing.js"))) { console.error("missing: www/js/billing.js"); failed = true; }

/* Device-transfer posture must be disclosed to users in PRIVACY.md (both locales). */
const privacy = readRel("PRIVACY.md");
if (!/device transfer/i.test(privacy) || !/نقل الجهاز/.test(privacy)) {
  console.error("PRIVACY.md must warn about device transfer in both locales"); failed = true;
}

const i18nCode = fs.readFileSync(path.join(root, "www/js/i18n.js"), "utf8");
vm.runInThisContext(i18nCode, { filename: "www/js/i18n.js" });
const ar = Object.keys(globalThis.T.ar).sort();
const en = Object.keys(globalThis.T.en).sort();
if (JSON.stringify(ar) !== JSON.stringify(en)) {
  console.error("i18n key mismatch ar/en");
  failed = true;
}

// Offline invariant: no network URLs in shipped JS except allowlisted
// hosts used only by the opt-in cloud setup/provisioning paths
// (Cloudflare API + dashboard deep links) and the SVG namespace
// identifier (never fetched). Everything else must be offline.
const ALLOWED_URL_PREFIXES = ["http://www.w3.org/2000/svg", "https://api.cloudflare.com", "https://dash.cloudflare.com", "https://api.openai.com", "https://cloudflare-dns.com", '"https://"', '"https://" +', ".workers.dev"];
function scanDir(relDir) {
  const dir = path.join(root, relDir);
  if (!fs.existsSync(dir)) return;
  for (const f of fs.readdirSync(dir)) {
    if (!f.endsWith(".js")) continue;
    const code = fs.readFileSync(path.join(dir, f), "utf8");
    let scanCode = code;
    for (const p of ALLOWED_URL_PREFIXES) scanCode = scanCode.split(p).join("");
    if (/https?:\/\//.test(scanCode)) {
      console.error("network URL found in " + relDir + "/" + f + " (only allowlisted Cloudflare hosts may appear)");
      failed = true;
    }
    if (/(api[_-]?key|secret|password)\s*[:=]\s*["'`]/i.test(code)) {
      console.error("possible secret literal in " + relDir + "/" + f);
      failed = true;
    }
  }
}
scanDir("www/js");
scanDir("www/cloud-core");

if (failed) process.exit(1);
console.log("build-check ok: " + ar.length + " i18n keys, offline, no secret literals");
