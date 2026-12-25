# Agent guide: local patches on `patch-1`

This fork (`Sadzurami/node-steam-user`) tracks upstream `DoctorMcKay/node-steam-user`. The `patch-1` branch is
upstream `master` plus a small set of local patches. Use this guide to re-apply them when upstream moves.

## Branches and remotes

- `origin` is this fork. `origin/master` mirrors upstream `master`. If it's behind, sync it first, e.g.
  `gh repo sync Sadzurami/node-steam-user -b master`, or add an `upstream` remote and merge `upstream/master`.
- `patch-1` = `master` + local patches + tests + this doc. It's updated by **merging** `master` into it; history is
  never rewritten.

## Patches

Every patch is in `components/` (patch 8 also removes two lines from `index.js`) and marked with a short `[Local patch]` comment that links to its section in
[patches.md](./patches.md), which holds the full rationale and design notes. Find them with
`grep -rn "Local patch" components`.

| # | File | What | Why |
|---|------|------|-----|
| 1 | `components/friends.js` | The `EMsg.ClientPersonaState` handler is a no-op (`function() {}`). The original body is deleted, not commented out. | Works around [upstream #441](https://github.com/DoctorMcKay/node-steam-user/issues/441). Persona updates are never processed, cached in `client.users`, or emitted as `user` events. |
| 2 | `components/09-logon.js`, `logOn()` | Inside the `process.nextTick(async () => …)` callback, the `Already logged on` / `Already attempting to log on` errors go to `this.emit('error', err); return;` instead of being thrown. | Works around [upstream #432](https://github.com/DoctorMcKay/node-steam-user/pull/432). A throw there becomes an unhandled rejection that kills the whole process, not just this client. |
| 3 | `components/09-logon.js`, top of file plus `_doConnection()` | Process-wide shared CM list cache: `CM_LIST_CACHE`, `CM_LIST_CACHE_TTL` (60s), `CM_LIST_LOAD_STEP` (10), `getSharedCmList()`, `isEmptyCmList()`, `bumpSharedCmLoad()`. `_doConnection` calls `getSharedCmList(this, getCmListQueryString)` instead of `this._apiRequest(..., 'GetCMListForConnect', 1, query, 300)`. It also calls `bumpSharedCmLoad(cmListResponse, chosenServer)` right after `this._lastChosenCM = chosenServer;`. | Stops every bot or reconnect from sending its own `GetCMListForConnect` request. See [patches.md](./patches.md#3-shared-cm-list-cache) for the design: cache key, in-flight sharing, TTL, eviction on failure or empty list, and the `wtd_load` bump. |
| 4 | `components/02-connection.js`, `_getProxyAgent()`; `README.md`, `socksProxy` option | `socksProxy` URLs starting with `socks5://` / `socks4://` (case-insensitive) are rewritten to `socks5h://` / `socks4a://` before being passed to `SocksProxyAgent`. `_getProxyAgent` also takes an optional `secure` argument (default `true`) that's forwarded to `StdLib.HTTP.getProxyAgent`. | DNS leak: `socks-proxy-agent` resolves hostnames locally for `socks5` and `socks4`, so lookups for `api.steampowered.com`, CM WebSocket hosts, etc. bypass the proxy. With `h`/`a`, the proxy resolves them. SOCKS4-only proxies without 4a support won't work anymore; the README's `socksProxy` section says so. |
| 5 | `components/cdn.js`, `download()` plus `_getCdnProxyAgent()` | `download(url, hostHeader, agent, …)` takes an agent and sets `options.agent`. `getRawManifest` and `downloadChunk` pass `this._getCdnProxyAgent(url)`, which returns `this._getProxyAgent(url.startsWith('https://'))`. | DNS and IP leak: upstream CDN downloads use plain `http`/`https.request` and ignore `httpProxy` and `socksProxy`, so they resolve `*.steamcontent.com` locally and connect from the real IP. |
| 6 | `components/09-logon.js`, `REFRESH_TOKEN_MIN_LIFETIME` plus `logOn()` | Inside the `process.nextTick` callback, right after the `details.refreshToken` validation block, the effective token (`this._logOnDetails.access_token`, so `logOn(true)` relogons are covered too) is decoded. If `exp` is less than 10 minutes away, logon stops with `this._connecting = false; this.emit('error', err); return;`. `err.eresult` is `EResult.Expired`. | Upstream never checks `exp`. An expired token is sent to the CM anyway, and auto-relogon keeps retrying with it. See [patches.md](./patches.md#6-refresh-token-expiry-check). |
| 7 | `components/02-connection.js`, `_handleConnectionClose()` and `_cleanupClosedConnection()` | `_cleanupClosedConnection` also clears `_logonMsgTimeout`, and cancels and deletes `_loginSession` if password auth is still in progress (`_logOnDetails.password` is set). When the connection closes before logon, the retry sets `_connecting = true` and `_connectionClosed = false` before calling `_doConnection()`. | Upstream, `logOff()` while waiting for the logon response logs back in 6s later, and a connection dropped before logon is never retried, so the client hangs. After `logOff()` during password auth, the old login session carries on and can log back in or break the next logon. Keep all three parts together; see [patches.md](./patches.md#7-logon-timers). |
| 8 | `components/02-connection.js`, `_handleConnectionClose()`, `_handleConnectionTimeout()`, `_cancelReconnectTimers()`; `components/connection_protocols/tcp.js` and `websocket.js`, `timeout` handlers; `components/09-logon.js`, `_doConnection()`; `components/07-web.js`, `webLogOn()`; `components/apps.js`, `_resetChangelistUpdateTimer()` | The retry after a connection closes before logon uses `_exponentialBackoff('logOn', 1000, 60000)`, and `_reconnectForCloseDuringAuthTimeout` is removed (also from `index.js` and `_handleLogOnResponse`). The `timeout` handlers call `_handleConnectionTimeout(this)`, which retries immediately until `_connectTimeout` reaches 10s, then calls `_handleConnectionClose()`. The CM list retry is `_exponentialBackoff('cmList', 1000, 1000)`, cancelled in `_cancelReconnectTimers`. `webLogOn()` isn't retried and the changelist timer isn't started without a `steamID`. | Retries before logon ignore `autoRelogin` and never give up, so during an outage every bot reconnected every 1-10s. The other three retries outlived the connection: a second socket, an unhandled rejection, and PICS polling after `logOff()`. See [patches.md](./patches.md#8-retry-timers), including the timers that were left alone. |
| 9 | `components/09-logon.js`, `_handleLogOnResponse()`, case `EResult.OK` | `await session.renewRefreshToken()` is in a `try`/`catch` that logs the error as `debug`. After the renewal block, the handler returns before `webLogOn()` and the heartbeats if `!this.steamID`, `this._loggingOff`, or `this._connection` is no longer the connection from before the `await`. | With `renewRefreshTokens`, an error from Steam became an unhandled rejection that ended the process. So did disconnecting during the renewal, because `webLogOn()` throws while logged off. See [patches.md](./patches.md#9-refresh-token-renewal). |
| 10 | `components/09-logon.js`, `logOn()` and `_doConnection()` | Both set `let attempt = this._connectionAttempt = {}`: `logOn()` right after `_loggingOff = false`, `_doConnection()` at the start. They stop if `_connectionAttempt` has changed: `logOn()` after its last file read, `_doConnection()` next to both `_connectionClosed` checks. | `logOff()` followed by `logOn()` while the first logon waited for its files or the CM list opened two connections. Keep both assignments; see [patches.md](./patches.md#10-connection-attempts). |

Dropped on purpose; don't re-add these:

- The websocket "disconnected state on connection end" fix is now in upstream `components/connection_protocols/websocket.js`.
- The old "inconsistent machine id between logins" patch, which allowed `accountName` together with `refreshToken` and
  edited the README. Consumers use the `machineIdFormat` option instead.

## Tests

- Each patch has its own test file: `tests/persona-updates.test.js` (patch 1), `tests/repeated-logon.test.js` (patch 2),
  `tests/cm-list-cache.test.js` (patch 3), `tests/dns-leak.test.js` (patches 4-5),
  `tests/refresh-token-expiry.test.js` (patch 6), `tests/logon-timers.test.js` (patch 7),
  `tests/retry-timers.test.js` (patch 8), `tests/token-renewal.test.js` (patch 9), and
  `tests/connection-attempts.test.js` (patch 10). Shared helpers are in `tests/helpers.js`. They use Node's built-in test runner (`node:test` + `node:assert/strict`) and have no
  dependencies. Run them with `npm test`, which runs `node --test tests/*.test.js`.
  - Pass files, not the `tests/` directory: Node 22+ treats a directory argument as a module path.
  - `mock.timers` needs Node 20.4+ and prints an `ExperimentalWarning` on Node 20/22; that's expected. The library
    itself still supports the upstream `engines` range.
  - The files are CommonJS like the rest of the library, so Node doesn't warn about module type.
- Don't add test frameworks (or any other package) to `package.json`. Upstream CI caches `node_modules` under one fixed
  key (`Linux-node_modules`) for every Node version. Any change to the dependencies makes older npm versions crash
  with `Cannot read properties of null (reading 'edgesOut')` when they install on top of that cached copy, and the
  `syntax-check` job fails. Keeping the dependencies identical to upstream avoids that.
- CI: the `test` job in `.github/workflows/lint-and-syntax-check.yml` is local. It runs `npm test` on Node 20, 22 and
  24 without a cache.
- The tests call `SteamUser.prototype` methods on stub clients (the tests for patches 7-10 use real `SteamUser` instances)
  and don't touch the network.
  - The DNS leak tests start a local target server, a fake SOCKS4a/5 proxy and a fake HTTP CONNECT proxy on
    `127.0.0.1`, request the unresolvable `cdn.leak.invalid`, and record `dns.lookup` calls. Any local lookup fails
    the test. The CDN tests make the target answer `/depot/*` with 404 and mock `setTimeout`, because `download()`
    never clears its 10s idle timer.
  - The CM-list tests stop `_doConnection` right after a CM is chosen by making `_getProxyAgent` throw.
  - They set `_getCmListAttempts: 9` so that a failure emits `error` instead of scheduling a retry.
  - Each test gets a unique `localAddress` so that it uses its own cache entry.
  - The tests for patches 7-10 replace `WebSocket` in `websocket13` with a fake and stub `_apiRequest` to return a
    CM list (`FakeWebSocket` and `createClient` in `tests/helpers.js`). They count opened sockets while `mock.timers`
    advances the time.
  - The token renewal tests mock `renewRefreshToken` and `getWebCookies` of `steam-session`'s `LoginSession`, and call
    `_handleLogOnResponse` directly. The connection attempt tests hold back `_apiRequest` and `_readFiles`.
- If upstream renames any of these internals, update the stubs. The internals are `_doConnection`, `_apiRequest`,
  `_getProxyAgent`, `_getCdnProxyAgent`, `_getCmListAttempts`, `_cleanupClosedConnection`, `_ttlCache`, `_lastChosenCM`,
  `_handlerManager`, `_processUserPersona`, `_connecting`, `_connectTimeout`, `_disconnect`, `_handleLogOnResponse`,
  `_getChangelistUpdate`, `_readFiles`, and `TCPConnection`'s `_setupStream`. The CDN tests also rely on `getRawManifest` / `downloadChunk` calling
  `getContentServers`, `getManifestRequestCode` and `getDepotDecryptionKey`, and the tests for
  patches 7-10 on `connection_protocols/websocket.js` creating its socket with `new WS13.WebSocket(…)`.
- Sanity check: with `components/` reverted to upstream (`git checkout origin/master -- components`), 56 tests must
  fail (1 in `persona-updates.test.js`, 3 in `repeated-logon.test.js`, 4 in `cm-list-cache.test.js`, 11 in
  `dns-leak.test.js`, 3 in `refresh-token-expiry.test.js`, 9 in `logon-timers.test.js`, 15 in `retry-timers.test.js`,
  5 in `token-renewal.test.js`, 5 in `connection-attempts.test.js`). Commit or stash your changes first.
  Restore with `git checkout HEAD -- components`.
- `test/` is in upstream's `.gitignore`, so tests live in `tests/`. `tests/` and `docs/` are in `.npmignore`.

## Updating after upstream changes

1. Run `git fetch origin && git checkout patch-1 && git merge origin/master`.
2. If there are conflicts, they're almost always in `components/09-logon.js` (`logOn` or `_doConnection`) or in
   `components/friends.js` (the `ClientPersonaState` handler).
   - Take upstream's version of the surrounding code, then re-apply the patch from the table above.
   - Keep the `[Local patch]` comments and their `docs/patches.md` links.
   - Watch for these upstream changes:
     - the `GetCMListForConnect` call or its query fields (`cmtype`, `cellid`). If query fields change, update the cache key in `getSharedCmList`.
     - how `chosenServer` is picked (it's still sorted by `wtd_load` and randomly chosen from the 5 lowest).
     - the retry and `No Steam servers available` handling.
     - whether `logOn` still throws in `nextTick`.
     - `_getProxyAgent` (patch 4) and the `download()` helper and its callers in `cdn.js` (patch 5). If a new CDN or HTTP
       call site appears, make sure it gets a proxy agent too.
     - the `socks-proxy-agent` version: if it changes, recheck which schemes resolve locally (`parseSocksProxy`).
     - the `refreshToken` validation block in `logOn` and where the token is stored (`_logOnDetails.access_token`).
       If upstream adds its own expiry check, drop patch 6.
     - `_connectionClosed`, `_logonMsgTimeout` and `_loginSession`: where they're set, checked and cleared, and that
       `_logOnDetails.password` is still deleted once password auth succeeds (patch 7).
     - new `setTimeout` calls that retry something, new uses of `_reconnectForCloseDuringAuthTimeout`, and where the
       `logOn` backoff is reset (patch 8).
     - what `_handleLogOnResponse` does after the token renewal: anything new there is skipped if the client disconnected
       (patch 9).
     - new `await`s in `logOn` or `_doConnection`: check `_connectionAttempt` after them (patch 10).
   - If upstream fixes #432, #441, the DNS leaks, the logon timers, the retry timers, the token renewal or the double connection itself, drop that patch and its tests, and update this doc and `patches.md`.
3. `package.json`: keep upstream's version, fields and dependencies. The only local addition is the
   `"test": "node --test tests/*.test.js"` script. Upstream has `package-lock=false`.
   In the workflow, keep upstream's jobs as they are and re-add the local `test` job if a merge drops it.
4. Run `npm install`, `npm test`, and `npx eslint components tests`.
5. Review `git diff origin/master patch-1 -- components index.js README.md`. It should contain only the patches from the table above.
6. Commit the merge and any fixes, then push `patch-1`.
