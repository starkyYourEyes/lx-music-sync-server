# User API Sync Implementation Plan

> 自定义音源同步功能已于 2026-12-10 移除。

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add `userApi` custom source synchronization to the sync server protocol.

**Architecture:** The server stores a per-user decoded `userApi` payload in `userApi.json`, computes a stable MD5 that ignores `updatedAt`, and syncs the full payload to clients that negotiate `userApi`. Realtime changes flow through a `user_api_changed` event and are broadcast only to ready clients for the same user.

**Tech Stack:** TypeScript, Node.js, `message2call`, existing `ws` sync framework.

---

### Task 1: Types And Protocol Wiring

**Files:**
- Create: `src/types/user_api_sync.d.ts`
- Modify: `src/types/common.d.ts`
- Modify: `src/types/sync_common.d.ts`
- Modify: `src/types/ws.d.ts`
- Modify: `src/constants.ts`

- [ ] **Step 1: Write failing type/build test**

Run: `npm run build`
Expected: FAIL until `userApi` protocol types and module references exist.

- [ ] **Step 2: Add `LX.Sync.UserApi` action and payload types**

Define `ApiInfo`, `Data`, and `ActionList` with `user_api_data_overwrite`.

- [ ] **Step 3: Add feature config and socket queues**

Add `UserApiConfig`, `EnabledFeatures.userApi`, `moduleReadys.userApi`, and `remoteQueueUserApi`.

- [ ] **Step 4: Run build**

Run: `npm run build`
Expected: Type errors move to missing implementation files.

### Task 2: User API Data Management

**Files:**
- Create: `src/modules/userApi/userApiDataManage.ts`
- Create: `src/modules/userApi/manage.ts`
- Create: `src/modules/userApi/event.ts`
- Create: `src/modules/userApi/index.ts`
- Modify: `src/constants.ts`
- Modify: `src/user/index.ts`
- Modify: `src/event.ts`
- Modify: `src/types/app.d.ts`

- [ ] **Step 1: Write failing behavior test**

Run: `npx ts-node -r tsconfig-paths/register tests/userApiSync.test.ts`
Expected: FAIL because `getStableUserApiMD5` and userApi management do not exist.

- [ ] **Step 2: Implement per-user `userApi.json` storage**

Store full `LX.Sync.UserApi.Data` with default `{ source: 'desktop', updatedAt: 0, apis: [] }`.

- [ ] **Step 3: Implement event overwrite**

Expose `global.event_userApi.user_api_data_overwrite(userName, data, isRemote)` and emit `user_api_changed` only for local changes.

- [ ] **Step 4: Run behavior test**

Run: `npx ts-node -r tsconfig-paths/register tests/userApiSync.test.ts`
Expected: Fails on missing sync module wiring, not storage.

### Task 3: Sync Module

**Files:**
- Create: `src/modules/userApi/sync/sync.ts`
- Create: `src/modules/userApi/sync/handler.ts`
- Create: `src/modules/userApi/sync/localEvent.ts`
- Create: `src/modules/userApi/sync/index.ts`
- Modify: `src/modules/index.ts`
- Modify: `src/server/sync/sync.ts`
- Modify: `src/server/sync/handler.ts`
- Modify: `src/server/server.ts`

- [ ] **Step 1: Add stable hash helpers**

Implement `normalizeUserApiData`, `getStableUserApiMD5`, `getLocalUserApiData`, and `getLocalUserApiMD5`.

- [ ] **Step 2: Implement initial sync**

Compare local and remote MD5; call `user_api_sync_set_data` only when they differ; finish with `user_api_sync_finished`.

- [ ] **Step 3: Implement client-originated action handler**

Apply overwrite locally, then rebroadcast to same-user `userApi` ready clients except the sender.

- [ ] **Step 4: Implement local event broadcast**

Register `user_api_changed` and broadcast full overwrite actions to same-user ready clients.

- [ ] **Step 5: Wire feature negotiation**

Add `userApi` to `FeaturesList`, `featureVersion`, module maps, initial sync, feature changed sync, and socket queue setup.

- [ ] **Step 6: Run tests and build**

Run: `npx ts-node -r tsconfig-paths/register tests/userApiSync.test.ts`
Run: `npm run build`
Expected: PASS.
