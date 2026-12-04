#!/usr/bin/env node
/**
 * The one place a version number is changed.
 *
 *   node scripts/bump-version.mjs <version>          write it everywhere, sync Cargo.lock
 *   node scripts/bump-version.mjs <version> --no-cargo   skip `cargo check` (tests, CI)
 *   node scripts/bump-version.mjs --check            every file agrees? (ci.yaml runs this)
 *
 * The version lives in seven places. Five are hand-edited sources, two are
 * lock files that must follow them:
 *
 *   package.json                              "version"
 *   package-lock.json                         "version" and packages[""].version
 *   src-tauri/tauri.conf.json                 "version"  (bundle file names, updater)
 *   src-tauri/Cargo.toml                      [package] version
 *   src-tauri/Cargo.lock                      the `lantern` package entry
 *   src-tauri/gen/apple/lantern_iOS/Info.plist CFBundleShortVersionString, CFBundleVersion
 *   src-tauri/gen/apple/project.yml           the same two keys (xcodegen's source for the plist)
 *
 * The iOS plist is the one that drifted: nothing on the desktop path reads it,
 * so it sat three versions behind until v2.18.1. Every file is edited as text,
 * replacing only the value, so the plist keeps its hand-written comment above
 * `UTImportedTypeDeclarations` (xcodegen has eaten it three times) and the
 * JSON files keep their formatting.
 *
 * Android (reserved): when the project gains `src-tauri/gen/android`, its
 * versionName is this version and its versionCode is `androidVersionCode()`.
 * Tauri derives both from tauri.conf.json at build time, so nothing extra is
 * written today; `--check` already reports the code it would use.
 *
 * A pre-release version (`4.0.1-rc.1`) is allowed: the desktop files carry it
 * whole, the iOS plist carries the numeric core (`4.0.1`) because App Store
 * Connect accepts nothing else there.
 */

import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const SEMVER = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;

export function parseVersion(version) {
  const m = SEMVER.exec(version);
  if (!m) throw new Error(`not a version: "${version}" (expected 1.2.3 or 1.2.3-rc.1)`);
  const [major, minor, patch] = [m[1], m[2], m[3]].map(Number);
  return { major, minor, patch, pre: m[4] ?? null, core: `${major}.${minor}.${patch}` };
}

/**
 * Tauri's own derivation for Android when no versionCode is set:
 * major * 1,000,000 + minor * 1,000 + patch. Strictly increasing as long as
 * minor and patch stay below 1000, which the Play Store needs.
 */
export function androidVersionCode(version) {
  const { major, minor, patch } = parseVersion(version);
  if (minor > 999 || patch > 999) throw new Error(`${version}: minor and patch must stay below 1000 for Android`);
  return major * 1_000_000 + minor * 1_000 + patch;
}

// ---------------------------------------------------------------------------
// Per-file readers and writers. Each takes and returns text.
// ---------------------------------------------------------------------------

/** The first top-level `"version": "…"` of a JSON file. */
const JSON_TOP_VERSION = /^(\s*"version":\s*")([^"]*)(")/m;

export function readJsonVersion(text) {
  return JSON_TOP_VERSION.exec(text)?.[2] ?? null;
}
export function writeJsonVersion(text, version) {
  if (!JSON_TOP_VERSION.test(text)) throw new Error("no top-level version field");
  return text.replace(JSON_TOP_VERSION, `$1${version}$3`);
}

/** package-lock.json: the top-level field and the root package's copy. */
const LOCK_ROOT_PACKAGE = /("packages":\s*\{\s*"":\s*\{[^{}]*?"version":\s*")([^"]*)(")/;

export function readPackageLockVersions(text) {
  return [readJsonVersion(text), LOCK_ROOT_PACKAGE.exec(text)?.[2] ?? null];
}
export function writePackageLockVersion(text, version) {
  if (!LOCK_ROOT_PACKAGE.test(text)) throw new Error('package-lock.json: no packages[""].version');
  return writeJsonVersion(text, version).replace(LOCK_ROOT_PACKAGE, `$1${version}$3`);
}

/** Cargo.toml: `version = "…"` inside `[package]`, never a dependency's. */
const CARGO_PACKAGE_VERSION = /(^\[package\][^[]*?^version\s*=\s*")([^"]*)(")/ms;

export function readCargoTomlVersion(text) {
  return CARGO_PACKAGE_VERSION.exec(text)?.[2] ?? null;
}
export function writeCargoTomlVersion(text, version) {
  if (!CARGO_PACKAGE_VERSION.test(text)) throw new Error("Cargo.toml: no [package] version");
  return text.replace(CARGO_PACKAGE_VERSION, `$1${version}$3`);
}

/** Cargo.lock: the `[[package]]` entry named `lantern`. */
const CARGO_LOCK_ENTRY = /(\[\[package\]\]\nname = "lantern"\nversion = ")([^"]*)(")/;

export function readCargoLockVersion(text) {
  return CARGO_LOCK_ENTRY.exec(text)?.[2] ?? null;
}
export function writeCargoLockVersion(text, version) {
  if (!CARGO_LOCK_ENTRY.test(text)) throw new Error('Cargo.lock: no package named "lantern"');
  return text.replace(CARGO_LOCK_ENTRY, `$1${version}$3`);
}

/** Info.plist: the `<string>` right after a given `<key>`. */
const plistKey = (key) => new RegExp(`(<key>${key}</key>\\s*<string>)([^<]*)(</string>)`);

export function readPlistVersions(text) {
  return {
    short: plistKey("CFBundleShortVersionString").exec(text)?.[2] ?? null,
    bundle: plistKey("CFBundleVersion").exec(text)?.[2] ?? null,
  };
}
export function writePlistVersion(text, version) {
  // App Store Connect accepts only digits and dots in both keys. The build
  // number CI uploads overrides CFBundleVersion anyway (ios-testflight.yml);
  // the file just has to stop lying about which version it is.
  const { core } = parseVersion(version);
  let out = text;
  for (const key of ["CFBundleShortVersionString", "CFBundleVersion"]) {
    const re = plistKey(key);
    if (!re.test(out)) throw new Error(`Info.plist: no ${key}`);
    out = out.replace(re, `$1${core}$3`);
  }
  return out;
}

/**
 * project.yml: xcodegen's source for Info.plist. `xcodegen generate` and
 * `tauri ios build` rewrite the plist from it, so a version left behind here
 * comes back over the plist on the next iOS build.
 */
const yamlKey = (key) => new RegExp(`^(\\s*${key}:\\s*"?)([^"\\n]*?)("?\\s*)$`, "m");

export function readProjectYmlVersions(text) {
  return [
    yamlKey("CFBundleShortVersionString").exec(text)?.[2] ?? null,
    yamlKey("CFBundleVersion").exec(text)?.[2] ?? null,
  ];
}
export function writeProjectYmlVersion(text, version) {
  const { core } = parseVersion(version);
  let out = text;
  for (const key of ["CFBundleShortVersionString", "CFBundleVersion"]) {
    const re = yamlKey(key);
    if (!re.test(out)) throw new Error(`project.yml: no ${key}`);
    out = out.replace(re, `$1${core}$3`);
  }
  return out;
}

// ---------------------------------------------------------------------------
// The file table
// ---------------------------------------------------------------------------

export const FILES = [
  {
    file: "package.json",
    read: (t) => [readJsonVersion(t)],
    write: writeJsonVersion,
    expect: (v) => [v],
  },
  {
    file: "package-lock.json",
    read: readPackageLockVersions,
    write: writePackageLockVersion,
    expect: (v) => [v, v],
  },
  {
    file: "src-tauri/tauri.conf.json",
    read: (t) => [readJsonVersion(t)],
    write: writeJsonVersion,
    expect: (v) => [v],
  },
  {
    file: "src-tauri/Cargo.toml",
    read: (t) => [readCargoTomlVersion(t)],
    write: writeCargoTomlVersion,
    expect: (v) => [v],
  },
  {
    file: "src-tauri/Cargo.lock",
    read: (t) => [readCargoLockVersion(t)],
    write: writeCargoLockVersion,
    expect: (v) => [v],
  },
  {
    file: "src-tauri/gen/apple/lantern_iOS/Info.plist",
    read: (t) => {
      const { short, bundle } = readPlistVersions(t);
      return [short, bundle];
    },
    write: writePlistVersion,
    expect: (v) => [parseVersion(v).core, parseVersion(v).core],
  },
  {
    file: "src-tauri/gen/apple/project.yml",
    read: readProjectYmlVersions,
    write: writeProjectYmlVersion,
    expect: (v) => [parseVersion(v).core, parseVersion(v).core],
  },
];

/**
 * Compare every file against `package.json`. Returns one row per file with
 * what it holds, what it should hold, and whether they match.
 */
export function checkVersions(readFile) {
  const version = readJsonVersion(readFile("package.json"));
  parseVersion(version);
  const rows = FILES.map(({ file, read, expect }) => {
    const found = read(readFile(file));
    const wanted = expect(version);
    const ok = found.length === wanted.length && found.every((v, i) => v === wanted[i]);
    return { file, found: found.join(", "), wanted: wanted.join(", "), ok };
  });
  return { version, rows, ok: rows.every((r) => r.ok) };
}

export function bumpVersion(version, readFile, writeFile) {
  parseVersion(version);
  // Read everything before writing anything, so a file that cannot be parsed
  // leaves the tree untouched instead of half-bumped.
  const next = FILES.map(({ file, write }) => [file, write(readFile(file), version)]);
  for (const [file, text] of next) writeFile(file, text);
  return next.map(([file]) => file);
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function main(argv) {
  const root = process.env.LANTERN_ROOT ? path.resolve(process.env.LANTERN_ROOT) : ROOT;
  const readFile = (f) => readFileSync(path.join(root, f), "utf8");
  const writeFile = (f, t) => writeFileSync(path.join(root, f), t);

  if (argv.includes("--check")) {
    const { version, rows, ok } = checkVersions(readFile);
    for (const r of rows) {
      console.log(`${r.ok ? "ok " : "BAD"}  ${r.file}: ${r.found}${r.ok ? "" : `  (want ${r.wanted})`}`);
    }
    console.log(`android: versionName ${version}, versionCode ${androidVersionCode(version)}`);
    if (!ok) {
      console.error(
        `\nVersion numbers disagree with package.json (${version}). ` +
          "Fix with: node scripts/bump-version.mjs <version>",
      );
      process.exit(1);
    }
    console.log(`\nall files at ${version}`);
    return;
  }

  const version = argv.find((a) => !a.startsWith("--"));
  if (!version) {
    console.error("usage: node scripts/bump-version.mjs <version> [--no-cargo] | --check");
    process.exit(2);
  }
  const written = bumpVersion(version, readFile, writeFile);
  for (const f of written) console.log(`wrote ${f}`);

  const notes = `docs/releases/v${version}.md`;
  if (!existsSync(path.join(root, notes))) {
    console.log(`\nno release notes yet: copy docs/releases/TEMPLATE.md to ${notes} and fill it in`);
  }

  if (argv.includes("--no-cargo")) return;
  // Cargo.lock was edited as text above; `cargo check` confirms cargo agrees
  // (and would rewrite the entry itself if the format ever changed).
  const cargo = spawnSync("cargo", ["check"], { cwd: path.join(root, "src-tauri"), stdio: "inherit" });
  if (cargo.status !== 0) process.exit(cargo.status ?? 1);
  const after = checkVersions(readFile);
  if (!after.ok) {
    console.error("cargo check left the files disagreeing — see --check");
    process.exit(1);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message ?? error);
    process.exit(1);
  }
}
