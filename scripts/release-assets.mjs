#!/usr/bin/env node
/**
 * Check a release's asset list against what a release is supposed to carry,
 * and give every asset its display name.
 *
 *   node scripts/release-assets.mjs <tag> [--version 1.2.3] [--label] [--summary file]
 *        [--delete-draft]
 *
 *   --version       the version the bundle file names carry (default: the tag
 *                   without its `v`; a rehearsal passes package.json's)
 *   --label         set each asset's label (the name GitHub shows); file names
 *                   never change — the updater and old links depend on them
 *   --summary f     append the table to f (the run page: $GITHUB_STEP_SUMMARY)
 *   --delete-draft  delete the release afterwards — rehearsals only, and only
 *                   while it is still a draft
 *
 * Exits 1 when an expected asset is missing, an unexpected one is present, or
 * one is implausibly small. Never downloads anything: names and sizes are the
 * whole check (AGENTS.md → Commits & Releases).
 */

import { appendFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The phone APK release.yml attaches (arm64-v8a: every Android phone sold in
 * years). The in-app update prompt on Android links to this exact name
 * (`src-tauri/src/platform/update/mod.rs` → `apk_url`), so it never changes.
 */
export function androidApkName(version) {
  return `Lantern_${version}_arm64.apk`;
}

/**
 * The assets every release carries — the six since the updater landed, plus
 * the Android APK — with the smallest size that is still plausible for each
 * kind and the label GitHub shows instead of the file name.
 */
export function expectedAssets(version) {
  const updater = "自动更新用，无需下载";
  return [
    { name: `Lantern_${version}_aarch64.dmg`, minBytes: 5_000_000, label: "macOS 安装包（Apple Silicon）" },
    { name: `Lantern_${version}_x64-setup.exe`, minBytes: 5_000_000, label: "Windows 安装包" },
    { name: androidApkName(version), minBytes: 5_000_000, label: "Android 安装包" },
    { name: `Lantern_${version}_x64-setup.exe.sig`, minBytes: 100, label: updater },
    { name: "Lantern_aarch64.app.tar.gz", minBytes: 5_000_000, label: updater },
    { name: "Lantern_aarch64.app.tar.gz.sig", minBytes: 100, label: updater },
    { name: "latest.json", minBytes: 200, label: updater },
  ];
}

/** Compare a release's assets (`[{ name, size }]`) with the expected list. */
export function compareAssets(assets, version) {
  const expected = expectedAssets(version);
  const byName = new Map(assets.map((a) => [a.name, a]));
  const rows = expected.map((e) => {
    const found = byName.get(e.name);
    let status = "ok";
    if (!found) status = "missing";
    else if (found.size < e.minBytes) status = "too small";
    return { name: e.name, size: found?.size ?? null, label: e.label, status };
  });
  const known = new Set(expected.map((e) => e.name));
  for (const a of assets) {
    if (!known.has(a.name)) rows.push({ name: a.name, size: a.size, label: null, status: "unexpected" });
  }
  return { rows, ok: rows.every((r) => r.status === "ok") };
}

export function renderTable(tag, { rows, ok }) {
  const size = (n) => (n === null ? "—" : n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${n} B`);
  return [
    `### Release ${tag}: ${ok ? "asset list complete" : "asset list does NOT match"}`,
    "",
    "| File | Size | Label | Check |",
    "|---|---|---|---|",
    ...rows.map((r) => `| \`${r.name}\` | ${size(r.size)} | ${r.label ?? ""} | ${r.status === "ok" ? "✅" : `❌ ${r.status}`} |`),
    "",
  ].join("\n");
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function gh(args) {
  const result = spawnSync("gh", args, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  if (result.status !== 0) throw new Error(`gh ${args.join(" ")}: ${result.stderr.trim()}`);
  return result.stdout;
}

/**
 * A draft has no `releases/tags/<tag>` URL, so find it in the list. The list
 * is newest first and a draft is always recent.
 */
function findRelease(repo, tag) {
  for (let page = 1; page <= 3; page++) {
    const list = JSON.parse(gh(["api", `repos/${repo}/releases?per_page=100&page=${page}`]));
    const hit = list.find((r) => r.tag_name === tag);
    if (hit) return hit;
    if (list.length < 100) break;
  }
  throw new Error(`no release for ${tag}`);
}

function flag(argv, name) {
  const i = argv.indexOf(name);
  return i === -1 ? null : argv[i + 1];
}

function main(argv) {
  const tag = argv.find((a, i) => !a.startsWith("--") && !(i > 0 && ["--version", "--summary"].includes(argv[i - 1])));
  if (!tag) {
    console.error("usage: release-assets.mjs <tag> [--version v] [--label] [--summary file] [--delete-draft]");
    process.exit(2);
  }
  const repo = process.env.GH_REPO ?? process.env.GITHUB_REPOSITORY;
  if (!repo) throw new Error("set GH_REPO=owner/name");
  const version = flag(argv, "--version") ?? tag.replace(/^v/, "");

  const release = findRelease(repo, tag);
  const result = compareAssets(release.assets.map((a) => ({ name: a.name, size: a.size })), version);
  const table = renderTable(tag, result);
  console.log(table);
  const summary = flag(argv, "--summary");
  if (summary) appendFileSync(summary, `${table}\n`);

  if (argv.includes("--label")) {
    const labels = new Map(expectedAssets(version).map((e) => [e.name, e.label]));
    for (const asset of release.assets) {
      const label = labels.get(asset.name);
      if (!label || asset.label === label) continue;
      gh(["api", "-X", "PATCH", `repos/${repo}/releases/assets/${asset.id}`, "-f", `name=${asset.name}`, "-f", `label=${label}`]);
      console.log(`labelled ${asset.name}: ${label}`);
    }
  }

  if (argv.includes("--delete-draft")) {
    if (!release.draft) throw new Error(`${tag} is published — refusing to delete it`);
    gh(["api", "-X", "DELETE", `repos/${repo}/releases/${release.id}`]);
    console.log(`deleted draft release ${tag}`);
  }

  if (!result.ok) process.exit(1);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message ?? error);
    process.exit(1);
  }
}
