# Agent guide: local patches on `patch-1`

This fork (`Sadzurami/node-steam-user`) tracks upstream `DoctorMcKay/node-steam-user`. The `patch-1` branch is
upstream `master` plus a small set of local patches. Use this guide to re-apply them when upstream moves.

## Branches and remotes

- `origin` is this fork. `origin/master` mirrors upstream `master`. If it's behind, sync it first, e.g.
  `gh repo sync Sadzurami/node-steam-user -b master`, or add an `upstream` remote and merge `upstream/master`.
- `patch-1` = `master` + local patches + tests + this doc. It's updated by **merging** `master` into it; history is
  never rewritten.

## Patches

Every patch is in `components/`. Find them with `grep -rn "Local patch\|issues/441" components`.

| # | File | What | Why |
|---|------|------|-----|
| 1 | `components/friends.js` | The `EMsg.ClientPersonaState` handler is a no-op (`function() {}`). The original body is deleted, not commented out. | Works around [upstream #441](https://github.com/DoctorMcKay/node-steam-user/issues/441). Persona updates are never processed, cached in `client.users`, or emitted as `user` events. |
| 2 | `components/09-logon.js`, `logOn()` | Inside the `process.nextTick(async () => …)` callback, the `Already logged on` / `Already attempting to log on` errors go to `this.emit('error', err); return;` instead of being thrown. | Works around [upstream #432](https://github.com/DoctorMcKay/node-steam-user/pull/432). A throw there becomes an unhandled rejection that kills the whole process, not just this client. |
| 3 | `components/09-logon.js`, top of file plus `_doConnection()` | Process-wide shared CM list cache: `CM_LIST_CACHE`, `CM_LIST_CACHE_TTL` (60s), `CM_LIST_LOAD_STEP` (10), `getSharedCmList()`, `isEmptyCmList()`, `bumpSharedCmLoad()`. `_doConnection` calls `getSharedCmList(this, getCmListQueryString)` instead of `this._apiRequest(..., 'GetCMListForConnect', 1, query, 300)`. It also calls `bumpSharedCmLoad(cmListResponse, chosenServer)` right after `this._lastChosenCM = chosenServer;`. | Stops every bot or reconnect from sending its own `GetCMListForConnect` request. See the long comment block above `CM_LIST_CACHE` for the design: cache key, in-flight sharing, TTL, eviction on failure or empty list, and the `wtd_load` bump. |

Dropped on purpose; don't re-add these:

- The websocket "disconnected state on connection end" fix is now in upstream `components/connection_protocols/websocket.js`.
- The old "inconsistent machine id between logins" patch, which allowed `accountName` together with `refreshToken` and
  edited the README. Consumers use the `machineIdFormat` option instead.

## Tests

- `tests/patches.test.js` covers all three patches. It uses Node's built-in test runner (`node:test` +
  `node:assert/strict`) and has no dependencies. Run it with `npm test`, which runs `node --test tests/*.test.js`.
  - Pass files, not the `tests/` directory: Node 22+ treats a directory argument as a module path.
  - `mock.timers` needs Node 20.4+ and prints an `ExperimentalWarning` on Node 20/22; that's expected. The library
    itself still supports the upstream `engines` range.
  - The file is CommonJS like the rest of the library, so Node doesn't warn about module type.
- Don't add test frameworks (or any other package) to `package.json`. Upstream CI caches `node_modules` under one fixed
  key (`Linux-node_modules`) for every Node version. Any change to the dependencies makes older npm versions crash
  with `Cannot read properties of null (reading 'edgesOut')` when they install on top of that cached copy, and the
  `syntax-check` job fails. Keeping the dependencies identical to upstream avoids that. (Vitest was tried and dropped
  for this reason and because of an npm 10 peer-dependency crash.)
- CI: the `test` job in `.github/workflows/lint-and-syntax-check.yml` is local. It runs `npm test` on Node 20, 22 and
  24 without a cache.
- The tests call `SteamUser.prototype` methods on stub clients and don't touch the network.
  - The CM-list tests stop `_doConnection` right after a CM is chosen by making `_getProxyAgent` throw.
  - They set `_getCmListAttempts: 9` so that a failure emits `error` instead of scheduling a retry.
  - Each test gets a unique `localAddress` so that it uses its own cache entry.
- If upstream renames any of these internals, update the stubs. The internals are `_doConnection`, `_apiRequest`,
  `_getProxyAgent`, `_getCmListAttempts`, `_cleanupClosedConnection`, `_ttlCache`, `_lastChosenCM`, `_handlerManager`,
  and `_processUserPersona`.
- Sanity check: with `components/` reverted to upstream (`git stash push -- components`), 8 tests must fail. Restore
  with `git stash pop`.
- `test/` is in upstream's `.gitignore`, so tests live in `tests/`. `tests/` and `docs/` are in `.npmignore`.

## Updating after upstream changes

1. Run `git fetch origin && git checkout patch-1 && git merge origin/master`.
2. If there are conflicts, they're almost always in `components/09-logon.js` (`logOn` or `_doConnection`) or in
   `components/friends.js` (the `ClientPersonaState` handler).
   - Take upstream's version of the surrounding code, then re-apply the patch from the table above.
   - Keep the `[Local patch]` comments.
   - Watch for these upstream changes:
     - the `GetCMListForConnect` call or its query fields (`cmtype`, `cellid`). If query fields change, update the cache key in `getSharedCmList`.
     - how `chosenServer` is picked (it's still sorted by `wtd_load` and randomly chosen from the 5 lowest).
     - the retry and `No Steam servers available` handling.
     - whether `logOn` still throws in `nextTick`.
   - If upstream fixes #432 or #441 itself, drop that patch and its tests, and update this doc.
3. `package.json`: keep upstream's version, fields and dependencies. The only local addition is the
   `"test": "node --test tests/*.test.js"` script. Upstream has `package-lock=false`.
   In the workflow, keep upstream's jobs as they are and re-add the local `test` job if a merge drops it.
4. Run `npm install`, `npm test`, and `npx eslint components tests`.
5. Review `git diff origin/master patch-1 -- components`. It should contain only the patches from the table above.
6. Commit the merge and any fixes, then push `patch-1`.
