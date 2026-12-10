# Playlist Profile Sync Implementation Plan

> **For agentic workers:** Use superpowers:subagent-driven-development for the independent desktop task and reviews. Execute the server task locally. Steps use checkbox syntax for tracking.

**Goal:** Synchronize local playlist groups, HTTP(S) covers, descriptions and creation times through the independent server, alongside existing playlist and song ordering.

**Architecture:** Preserve `list:1`; register optional `listProfile:1` after list readiness. Reuse the existing mobile/desktop snapshot contract. Server storage is per user, serialized and atomically replaced, with per-device acknowledged bases. Desktop gains a client module using its existing metadata event/database layer.

**Tech Stack:** TypeScript, Node.js 16+ server, existing message2call and desktop syncRpc, node:test.

## Global Constraints

- Approved spec: `docs/superpowers/specs/2026-09-16-playlist-profile-sync-design.md`.
- Preserve pre-existing uncommitted changes; work in the current checkouts because the server depends on uncommitted module additions. Do not stage others' work.
- No new dependencies; do not migrate userApi v1 to v2 in this task.
- `listProfile:1` requires `list:1`. Old peers receive no new RPC calls.
- Portable fields only: description, coverUrl, group, createdAt. Existing normalization and snapshot limits apply verbatim.
- Never advance a shared snapshot before peer acknowledgement and successful persistence.
- Validate with temporary data, never the user's music database.

## Task 1: Server profile persistence and synchronization

**Files:** Create `src/modules/listProfile/{profile.js,profile.d.ts,snapshot.js,snapshot.d.ts,store.ts,index.ts}`, `src/types/list_profile_sync.d.ts`, and `tests/listProfileSync.test.ts`. Modify `src/modules/index.ts`, `src/constants.ts`, `src/types/{common,ws,sync_common}.d.ts`, `src/user/index.ts`, `src/server/{server.ts,sync/sync.ts,sync/handler.ts}`, and `src/modules/list/{listDataManage.ts,sync/sync.ts,sync/handler.ts}` as required by ordering and initialization tests.

**Interfaces:** Export `ProfileStore` with `getSnapshot(listIds)`, `getShared(clientId)`, `apply(base,next,listIds)`, `acknowledge(clientId,snapshot,mode)`, `removeDevice(clientId)`, and list reconciliation. Export sync module `{handler,sync,registerEvent,unregisterEvent}`. RPC names and values follow the approved spec and existing mobile handlers exactly.

- [x] Write failing tests for the missing capability, disk persistence, failed acknowledgement, offline fields, deletion/recreation and user isolation. Basic contract:
  ```ts
  assert.equal(featureVersion.listProfile, 1)
  await store.apply(base, next, ['default', 'love', 'one'])
  assert.equal(new ProfileStore(directory).getSnapshot(['one']).profiles.one.group, 'external')
  ```
- [x] Run `node -r ts-node/register -r tsconfig-paths/register --test tests/listProfileSync.test.ts` and confirm failure is caused by missing implementation.
- [x] Copy existing profile/snapshot protocol helpers (with provenance comments) and verify their behavior matches both peers; implement serialized durable storage and per-user sync, with deletion reconciliation after list changes and per-device dirty rounds capped at 20.
- [x] Wire registration, capability changes, socket queues, mode propagation and device cleanup. Use list authority for confirmed deletion while retaining unknown profiles that arrive before their list. Ensure asynchronous list loading completes before snapshots are exposed.
- [x] Run server tests, `tsc --noEmit`, and lint changed source. Review against the spec.

## Task 2: Desktop client support (independent subtask)

**Files:** Create desktop `src/main/modules/sync/client/modules/listProfile/index.ts` and `scripts/test-list-profile-client.js`. Modify desktop `src/main/modules/sync/client/modules/index.ts`, `src/main/modules/sync/client/client.ts`, `src/main/modules/sync/client/sync/handler.ts`, `src/main/types/sync.d.ts`; existing profile RPC types are in `src/main/types/sync_common.d.ts`.

**Interfaces:** Use `getProfileSnapshot`, `applyProfileSnapshot`, `onPlaylistMetadataChanged` from `@main/modules/sync/listProfileEvent`. Export `{handler,registerEvent,unregisterEvent}`. Client handlers are `profile_sync_get(socket)`, `profile_sync_apply(socket,base,next)`, `profile_sync_finished(socket)`. Request server sync using `socket.remoteQueueListProfile.profile_sync_request()`.

- [x] Add failing capability/client handler tests, including local edits, remote apply, list readiness, repeated finish, disconnect cleanup and edits during an RPC.
  ```js
  assert.deepEqual(await handler.getEnabledFeatures(socket, 'server', { list: 1, listProfile: 1 }), { list: { skipSnapshot: false }, listProfile: {} })
  ```
- [x] Run `node --test scripts/test-list-profile-client.js`, confirm RED.
- [x] Implement capability negotiation, queue creation and false readiness initialization. Apply via existing storage adapter, preserve local authority fields, and coalesce notifications to prevent request loops. Remove listeners on disconnect without removing a newer socket's listeners.
- [x] Run new tests plus existing profile and compatibility tests, desktop typecheck and changed source lint. Provide a report without committing unrelated changes.

## Task 3: Cross-project integration and delivery

**Files:** Create `tests/listProfileIntegration.test.ts` or a desktop script with cross-project harness; update server `Readme.md` and add `docs/playlist-profile-sync.md`.

**Interfaces:** Actual server sync module, desktop client and mobile client handlers connected using actual message2call/syncRpc; replace only platform storage/UI and transport with test adapters.

- [x] Test initial mobile + desktop exchange, online edits, rename/order/create/delete via list:1, offline independent edits, reconnect and actual file restart. The resulting profiles must have literal expected fields, not expectations calculated by the merge helper.
- [x] Test missing/disabled capability, failed apply/acknowledgement, user isolation and account field filtering. Use controlled RPC barriers for concurrency.
- [x] Resolve review findings, run server/desktop regression suites and required checks.
- [x] Build server and desktop main module using existing build commands; do not deploy or touch running user data.
- [x] Document feature inventory, connection steps, cover-link limitation, audio protocol mismatch and precise verification scope. Update the spec status and check completed tasks.

## Progress

- Plan approved through the user's acceptance of the design, 2026-09-16. Execution proceeds without further checkpoints requiring user input.

- Completed 2026-09-16: server 14/14, desktop 38/38; existing userApi test passed; server and desktop main TypeScript and production builds passed. Reviews clean after local-notification and legacy-only compatibility fixes. Existing unrelated changes preserved; implementation remains in current working trees, no deployment or installer packaging performed.
