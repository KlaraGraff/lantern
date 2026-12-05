import assert from "node:assert/strict";
import test from "node:test";

import {
  cloudSyncNotices,
  remoteErrorKey,
  unreadablePeers,
  type RemoteStatus,
  type RemoteSyncView,
} from "../src/components/settings/cloud-sync-status.ts";

const NOW = 1_800_000_000_000;
const PEER = "0b5f2a8e-1c3d-4e5f-8a9b-0c1d2e3f4a5b";

function status(overrides: Partial<RemoteStatus> = {}): RemoteStatus {
  return {
    passes: 3,
    last_success_ms: NOW - 60_000,
    last_error: null,
    failures_in_a_row: 0,
    own_conflict: null,
    refused: [],
    failed: [],
    held_deletions: [],
    remote_only_books: 0,
    last_bytes_up: 0,
    last_bytes_down: 0,
    ...overrides,
  };
}

function view(s: RemoteStatus | null, running = true): RemoteSyncView {
  return { signed_in: true, provider: "nutstore", server_url: null, username: "a@b.c", running, status: s };
}

const keys = (v: RemoteSyncView, peers = [] as { device_uuid: string; name: string }[]) =>
  cloudSyncNotices(v, peers, NOW).map((n) => n.key);

test("a recent clean pass reads as up to date", () => {
  assert.deepEqual(keys(view(status())), ["settings.cloudSync.status.ok"]);
});

test("an old clean pass reads as waiting, not as a problem", () => {
  assert.deepEqual(keys(view(status({ last_success_ms: NOW - 3_600_000 }))), ["settings.cloudSync.status.waiting"]);
});

test("a stopped runner asks to reconnect and hides everything else", () => {
  assert.deepEqual(keys(view(status({ own_conflict: "x" }), false)), ["settings.cloudSync.status.notRunning"]);
  assert.deepEqual(keys(view(null)), ["settings.cloudSync.status.notRunning"]);
});

test("each state that needs the user carries the action that resolves it", () => {
  const notices = cloudSyncNotices(
    view(
      status({
        own_conflict: "logs/x.jsonl",
        held_deletions: ["books/a.epub", "books/b.epub"],
        failed: [["books/big.epub", "too_large"]],
      }),
    ),
    [],
    NOW,
  );
  const actions = Object.fromEntries(notices.map((n) => [n.key, n.action?.command]));
  assert.equal(actions["settings.cloudSync.status.ownConflict"], "remote_sync_take_over");
  assert.equal(actions["settings.cloudSync.status.heldDeletions"], "remote_sync_confirm_deletions");
  assert.equal(actions["settings.cloudSync.status.booksCannotSync"], "remote_sync_retry_failed");
  assert.equal(notices.find((n) => n.key === "settings.cloudSync.status.heldDeletions")?.values?.count, 2);
  // Problems shown: no "up to date" line beside them.
  assert.ok(!notices.some((n) => n.key === "settings.cloudSync.status.ok"));
});

test("files that will retry on their own are counted apart from ones that cannot sync", () => {
  const notices = cloudSyncNotices(
    view(status({ failed: [["books/a.epub", "interrupted"], ["covers/b.img", "too_large"], ["books/c.epub", "offline"]] })),
    [],
    NOW,
  );
  const byKey = Object.fromEntries(notices.map((n) => [n.key, n]));
  assert.equal(byKey["settings.cloudSync.status.filesCannotSync"]?.values?.count, 1);
  assert.equal(byKey["settings.cloudSync.status.filesRetrying"]?.values?.count, 2);
  assert.equal(byKey["settings.cloudSync.status.filesRetrying"]?.action, undefined);
});

test("a peer whose snapshot was over the read cap is named", () => {
  const v = view(status({ refused: [[`logs/${PEER}.snapshot.json`, 99_000_000], ["books/huge.epub", 1]] }));
  const notices = cloudSyncNotices(v, [{ device_uuid: PEER, name: "Office PC" }], NOW);
  const line = notices.find((n) => n.key === "settings.cloudSync.status.peerUnreadable");
  assert.equal(line?.values?.name, "Office PC");
});

test("a failed pass names what the user can do", () => {
  assert.ok(keys(view(status({ last_error: "auth" }))).includes("settings.cloudSync.status.auth"));
  assert.ok(keys(view(status({ last_error: "offline" }))).includes("settings.cloudSync.status.offline"));
  assert.ok(keys(view(status({ last_error: "server_error" }))).includes("settings.cloudSync.status.error"));
});

test("command errors map to sentences", () => {
  assert.equal(remoteErrorKey("REMOTE_AUTH"), "settings.cloudSync.error.auth");
  assert.equal(remoteErrorKey("Error: REMOTE_NOT_FOUND"), "settings.cloudSync.error.notWebdav");
  assert.equal(remoteErrorKey("SYNC_ALREADY_ON"), "settings.cloudSync.error.alreadyOn");
  assert.equal(remoteErrorKey("something else"), "settings.cloudSync.error.generic");
});

test("a standby device names the relay and reports nothing else", () => {
  const v = view(status({ relay: { active: false, by_name: "MacBook" }, last_error: "offline" }));
  const notices = cloudSyncNotices(v, [], NOW);
  assert.deepEqual(notices.map((n) => n.key), ["settings.cloudSync.status.relayedBy"]);
  assert.deepEqual(notices[0].values, { name: "MacBook" });
});

test("the relay says so beside its usual status", () => {
  assert.deepEqual(keys(view(status({ relay: { active: true, by_name: null } }))), [
    "settings.cloudSync.status.ok",
    "settings.cloudSync.status.relaying",
  ]);
});

test("a switch that no longer matches the device's state has its own sentence", () => {
  assert.equal(remoteErrorKey("REMOTE_NOT_ALONGSIDE"), "settings.cloudSync.error.switchStale");
  assert.equal(remoteErrorKey("REMOTE_NOT_ALONE"), "settings.cloudSync.error.switchStale");
});

test("only devices whose own snapshot or log is over the cap count as unreadable", () => {
  const ids = unreadablePeers(status({ refused: [[`logs/${PEER}.jsonl`, 1], ["books/x.epub", 1], ["logs/not-a-uuid.jsonl", 1]] }));
  assert.deepEqual([...ids], [PEER]);
  assert.equal(unreadablePeers(null).size, 0);
});
