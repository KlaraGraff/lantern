#!/usr/bin/env node
// After an upload, hand the build to the public TestFlight group.
//
//   node scripts/testflight-distribute.mjs <build-number>
//
// Env: ASC_KEY_ID, ASC_ISSUER_ID, ASC_KEY_PATH (the .p8), and optionally
// BUNDLE_ID (default com.klaragraff.lantern), TESTFLIGHT_GROUP (default
// "Public"), WHAT_TO_TEST, SKIP_REVIEW=1 (add to the group, don't submit).
//
// Steps, all through the App Store Connect API and idempotent, so a rerun of
// the same build picks up where a previous run stopped:
//   1. wait until App Store Connect has processed the build (VALID);
//   2. write "What to Test" for it in the app's primary locale;
//   3. find the external group, or create it with a public link;
//   4. add the build to the group;
//   5. submit it for Beta App Review, unless a submission already exists.
// The public link starts working once the first build passes that review.
// No dependencies: the JWT is signed with node:crypto.

import { createPrivateKey, sign } from "node:crypto";
import { readFileSync, appendFileSync } from "node:fs";

const API = "https://api.appstoreconnect.apple.com/v1";
const env = (name, fallback) => {
  const v = process.env[name] ?? fallback;
  if (v === undefined || v === "") throw new Error(`${name} is not set`);
  return v;
};

const buildNumber = process.argv[2];
if (!buildNumber) throw new Error("usage: testflight-distribute.mjs <build-number>");
const keyId = env("ASC_KEY_ID");
const issuer = env("ASC_ISSUER_ID");
const key = createPrivateKey(readFileSync(env("ASC_KEY_PATH")));
const bundleId = env("BUNDLE_ID", "com.klaragraff.lantern");
const groupName = env("TESTFLIGHT_GROUP", "Public");
const whatToTest = process.env.WHAT_TO_TEST || "";
const skipReview = process.env.SKIP_REVIEW === "1";

const b64url = (buf) => Buffer.from(buf).toString("base64url");
function token() {
  const now = Math.floor(Date.now() / 1000);
  const head = b64url(JSON.stringify({ alg: "ES256", kid: keyId, typ: "JWT" }));
  const body = b64url(JSON.stringify({ iss: issuer, iat: now, exp: now + 15 * 60, aud: "appstoreconnect-v1" }));
  const sig = sign("sha256", Buffer.from(`${head}.${body}`), { key, dsaEncoding: "ieee-p1363" });
  return `${head}.${body}.${b64url(sig)}`;
}

async function api(method, path, body) {
  const res = await fetch(path.startsWith("http") ? path : API + path, {
    method,
    headers: { Authorization: `Bearer ${token()}`, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  const json = text ? JSON.parse(text) : {};
  if (!res.ok) {
    const err = new Error(`${method} ${path} → ${res.status}: ${JSON.stringify(json.errors ?? json)}`);
    err.status = res.status;
    err.body = json;
    throw err;
  }
  return json;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log("testflight:", ...a);

const apps = await api("GET", `/apps?filter[bundleId]=${encodeURIComponent(bundleId)}&fields[apps]=name,primaryLocale`);
const app = apps.data.find((a) => a) ?? null;
if (!app) {
  throw new Error(`No App Store Connect app for ${bundleId}. Create it once under Apps → + → New App.`);
}
log(`app ${app.attributes.name} (${app.id}), primary locale ${app.attributes.primaryLocale}`);

// 1. Processing usually takes 5–20 minutes; the build is not even listed at first.
let build;
const deadline = Date.now() + 60 * 60 * 1000;
for (;;) {
  const found = await api(
    "GET",
    `/builds?filter[app]=${app.id}&filter[version]=${encodeURIComponent(buildNumber)}&fields[builds]=version,processingState,expired`,
  );
  build = found.data[0];
  const state = build?.attributes.processingState ?? "NOT_LISTED_YET";
  if (state === "VALID") break;
  if (state === "FAILED" || state === "INVALID") throw new Error(`build ${buildNumber} is ${state}; see the email from App Store Connect`);
  if (Date.now() > deadline) throw new Error(`build ${buildNumber} still ${state} after 60 minutes`);
  log(`build ${buildNumber}: ${state}, waiting`);
  await sleep(30_000);
}
log(`build ${buildNumber} (${build.id}) is processed`);

// 2. "What to Test" — Beta App Review reads it, testers see it in TestFlight.
if (whatToTest) {
  const locs = await api("GET", `/builds/${build.id}/betaBuildLocalizations`);
  const locale = app.attributes.primaryLocale;
  const existing = locs.data.find((l) => l.attributes.locale === locale) ?? locs.data[0];
  if (existing) {
    await api("PATCH", `/betaBuildLocalizations/${existing.id}`, {
      data: { type: "betaBuildLocalizations", id: existing.id, attributes: { whatsNew: whatToTest } },
    });
  } else {
    await api("POST", `/betaBuildLocalizations`, {
      data: {
        type: "betaBuildLocalizations",
        attributes: { locale, whatsNew: whatToTest },
        relationships: { build: { data: { type: "builds", id: build.id } } },
      },
    });
  }
  log(`What to Test set (${locale})`);
}

// 3. The external group with a public link.
const groups = await api("GET", `/betaGroups?filter[app]=${app.id}&filter[name]=${encodeURIComponent(groupName)}`);
let group = groups.data.find((g) => g.attributes.name === groupName && !g.attributes.isInternalGroup);
if (!group) {
  group = (
    await api("POST", `/betaGroups`, {
      data: {
        type: "betaGroups",
        attributes: { name: groupName, publicLinkEnabled: true, publicLinkLimitEnabled: false, feedbackEnabled: true },
        relationships: { app: { data: { type: "apps", id: app.id } } },
      },
    })
  ).data;
  log(`created group "${groupName}" with a public link`);
} else if (!group.attributes.publicLinkEnabled) {
  group = (
    await api("PATCH", `/betaGroups/${group.id}`, {
      data: { type: "betaGroups", id: group.id, attributes: { publicLinkEnabled: true, publicLinkLimitEnabled: false } },
    })
  ).data;
  log(`turned on the public link of "${groupName}"`);
}

// 4. Adding a build that is already in the group is a no-op on Apple's side.
await api("POST", `/betaGroups/${group.id}/relationships/builds`, { data: [{ type: "builds", id: build.id }] });
log(`build added to "${groupName}"`);

// 5. Beta App Review. One submission per build; a 409 means it exists already.
let review = "skipped";
if (!skipReview) {
  try {
    const sub = await api("POST", `/betaAppReviewSubmissions`, {
      data: { type: "betaAppReviewSubmissions", relationships: { build: { data: { type: "builds", id: build.id } } } },
    });
    review = sub.data.attributes.betaReviewState;
  } catch (e) {
    if (e.status !== 409) throw e;
    const cur = await api("GET", `/builds/${build.id}/betaAppReviewSubmission`);
    review = cur.data?.attributes.betaReviewState ?? "already submitted";
  }
  log(`Beta App Review: ${review}`);
}

const link = (await api("GET", `/betaGroups/${group.id}`)).data.attributes.publicLink;
log(`public link: ${link ?? "(appears after the first build passes Beta App Review)"}`);
if (process.env.GITHUB_STEP_SUMMARY) {
  appendFileSync(
    process.env.GITHUB_STEP_SUMMARY,
    `### TestFlight\n\n- Build: ${buildNumber}\n- Group: ${groupName}\n- Beta App Review: ${review}\n- Public link: ${link ?? "after the first review passes"}\n`,
  );
}
