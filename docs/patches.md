# Local patches: design notes

Why each local patch on `patch-1` exists and how it works. The code has short `[Local patch]` comments that link
to the sections below. For the patch list, tests and the upstream merge procedure, see [agents.md](./agents.md).

## 1. Ignore persona updates

`components/friends.js`: the `EMsg.ClientPersonaState` handler is a no-op.

Works around [upstream #441](https://github.com/DoctorMcKay/node-steam-user/issues/441). Persona updates are never
processed, cached in `client.users`, or emitted as `user` events.

## 2. Emit `error` instead of throwing on repeated logon

`components/09-logon.js`, `logOn()`.

See [upstream #432](https://github.com/DoctorMcKay/node-steam-user/pull/432). The `Already logged on` /
`Already attempting to log on` checks run inside an async `process.nextTick` callback. A throw there becomes an
unhandled promise rejection that callers cannot catch, so it would crash the whole process (and every other bot in
it) instead of just this client. The errors are emitted as `error` events instead.

## 3. Shared CM list cache

`components/09-logon.js`: `CM_LIST_CACHE`, `CM_LIST_CACHE_TTL`, `CM_LIST_LOAD_STEP`, `getSharedCmList()`,
`isEmptyCmList()`, `bumpSharedCmLoad()`, and their call sites in `_doConnection()`.

### Why

Stock steam-user calls `ISteamDirectory/GetCMListForConnect` before every connection attempt and caches the result
only per `SteamUser` instance. With many bots in one process, that means one Steam Web API request per bot (and per
reconnect), which is wasteful and invites rate limiting.

### What

One module-level `Map` shared by all `SteamUser` instances in the process.

- **Key** = outgoing connection + query: `[socksProxy, httpProxy, localAddress, cmtype, cellid]`. Bots behind
  different proxies / local addresses never share a list, because the CM list returned by Steam (and which CMs are
  reachable) depends on where the request comes from. This is deliberately *not* a "per egress IP" strategy
  (resolving which proxies share an IP has its own limitations and is out of scope); identical connection settings
  are the unit.
- **Value** = the request promise itself, stored as soon as the request starts. Bots that start at the same time
  await the same in-flight request instead of each sending their own.
- **TTL** = `CM_LIST_CACHE_TTL`, counted from a successful response. A timer evicts the entry, so the `Map` does not
  keep lists for proxies that are no longer used. The timer is `unref`'d so it never keeps the process alive. Only
  the entry's own request is evicted; a newer request for the same key may already have replaced it.
- **Failures**: failed requests and empty server lists are evicted immediately, so the next attempt asks Steam
  again. steam-user's own error handling (10 attempts with 1s delay, `No Steam servers available`) is unchanged
  because the rejection / empty response is still handed back to `_doConnection` as before.
- **No per-instance cache**: steam-user's per-instance 300s `_ttlCache` is no longer used for this request (no
  `cacheSeconds` passed). Otherwise two caches with separate lifetimes would hold the same list: the bot that sent
  the request would keep reading its own copy instead of the shared entry, even after the shared entry had been
  refreshed. Its key also ignores the query string (`cmtype`/`cellid`).

### Cache TTL

`CM_LIST_CACHE_TTL` = 1 minute. With steady logons this already cuts requests to about one per minute per key
(instead of one per bot). A longer TTL (e.g. steam-user's own 300s) would save a few more requests, but 1 minute is preferred because:

- a CM that went down leaves the shared list within a minute. steam-user blocks a CM that failed for one bot
  (`CM_DQ_*`, 2 min), but only for that bot, so other bots can still pick it until the entry expires;
- the `wtd_load` bumps (see below) are reset every minute, so a steady stream of logons needs ~5x the rate before
  bumps push bots onto the much busier CMs. A burst of simultaneous logons shares one list whatever the TTL is, so
  the TTL does not change that case.

### Load bump

`CM_LIST_LOAD_STEP` = 10. Added to a CM's `wtd_load` in the shared list every time a client chooses it
(`bumpSharedCmLoad`, called right after `this._lastChosenCM = chosenServer;`). steam-user picks randomly among the 5 CMs with the lowest `wtd_load`, so
without this, every bot sharing a cached list would keep piling onto the same 5 CMs for the whole TTL. With it, the
load bots add to a CM is reflected locally and later bots drift to the next least-loaded CMs.

Why 10: in a live websockets list (50 CMs), the 8 least-loaded CMs had `wtd_load` ~17-23 and the next ones ~180+.
A step of 10 is bigger than the spread within that low group, so the CM that was just picked moves behind its peers
and bots rotate almost round-robin across the low group. Only after ~130 picks within one TTL would bots reach the
much busier CMs. A step of 1 barely changed the picks (simulated: 5 bots used 3.9 distinct CMs vs 3.4 without a
bump). A step of 25+ pushes bots onto CMs that Steam itself reports as far busier.

`bumpSharedCmLoad` mutates the shared (cached) response on purpose. `_doConnection` works on its own deep copy, so
this only affects clients that read the list afterwards. `wtd_load` arrives from VDF as a string; steam-user compares
it with `-`, so a number works the same way.

## 4. SOCKS proxy DNS leak

`components/02-connection.js`, `_getProxyAgent()`; `README.md`, `socksProxy` option.

`socks-proxy-agent` resolves hostnames locally for `socks5://` and `socks4://`, so lookups for
`api.steampowered.com`, CM WebSocket hosts, etc. bypass the proxy. `socksProxy` URLs with those schemes
(case-insensitive) are rewritten to `socks5h://` / `socks4a://`, so the proxy does the resolution. SOCKS4-only
proxies without 4a support won't work anymore; the README's `socksProxy` section says so.

`_getProxyAgent` also takes an optional `secure` argument (default `true`) that's forwarded to
`StdLib.HTTP.getProxyAgent`, used by patch 5.

## 5. CDN downloads through the proxy

`components/cdn.js`, `download()` and `_getCdnProxyAgent()`.

Upstream CDN downloads use plain `http`/`https.request` and ignore `httpProxy` and `socksProxy`, so they resolve
`*.steamcontent.com` locally and connect from the real IP. `download(url, hostHeader, agent, …)` now takes an agent
and sets `options.agent`. `getRawManifest` and `downloadChunk` pass `this._getCdnProxyAgent(url)`, which returns
`this._getProxyAgent(url.startsWith('https://'))`.

## 6. Refresh token expiry check

`components/09-logon.js`: `REFRESH_TOKEN_MIN_LIFETIME` and its check in `logOn()`.

Upstream (and `steam-session`) decode the refresh token JWT but never look at `exp`. An expired token is sent to the
CM anyway, and the failure only shows up as a generic logon error from Steam. Auto-relogon (`logOn(true)`) reuses the
saved token, so it can keep retrying with a token that is already dead.

The check runs inside the `process.nextTick` callback, right after the `details.refreshToken` validation. It checks
`this._logOnDetails.access_token` (where steam-user stores the refresh token), so both new logons and `logOn(true)`
are covered. If the token has an `exp` claim that is less than `REFRESH_TOKEN_MIN_LIFETIME` (10 minutes) away, logon
stops: `_connecting` is reset and an `error` is emitted with `eresult = EResult.Expired`.
It's emitted rather than thrown for the same reason as patch 2. Tokens without `exp` aren't checked.

The 10-minute margin leaves room for the post-logon work that uses the token (`renewRefreshTokens` renewal and
`webLogOn()`), so a token doesn't expire halfway through logging on.

## 7. Logon timers

`components/02-connection.js`, `_handleConnectionClose()` and `_cleanupClosedConnection()`.

Fixes two upstream bugs, plus a related one with password logons (see [Login session](#login-session)). All of them are
independent of `autoRelogin`:

- **`logOff()` while waiting for the logon response logged back in.** `_sendLogOn()` starts the 5s `_logonMsgTimeout`,
  and only `_handleLogOnResponse()` cleared it. After `logOff()` it still fired and queued a new logon.
  `_cleanupClosedConnection()` now clears it too.
- **A connection dropped before logon was never retried.** `_handleConnectionClose()` schedules `_doConnection()` in 1s,
  but `_cleanupClosedConnection()` has already set `_connectionClosed`. `_doConnection()` took that for a `logOff()` and
  returned, with no retry and no `error` event. The retry timer now resets the flag and sets `_connecting`, so a
  `logOn()` during the retry is rejected as usual. This is safe because `logOff()` cancels the timer, and a later
  `logOff()` sets the flag again. Only the first retry comes after 1s; later ones back off, see
  [patch 8](#8-retry-timers).

The two fixes belong together. The stray `_logonMsgTimeout` was the only thing that recovered from a connection dropped
after the logon message was sent, so clearing it without fixing the retry leaves that case hanging.

Sockets opened:

| Scenario                                       | Upstream    | Patched             |
| ---------------------------------------------- | ----------- | ------------------- |
| `logOff()` while the logon response is pending | 2 (bug)     | 1                   |
| Dropped once before the socket connects        | 1 (bug)     | 2, retried after 1s |
| Dropped once after the logon message is sent   | 2, after 6s | 2, after 1s         |
| Dropped, then `logOff()` during the 1s wait    | 1           | 1                   |
| Logon response never arrives                   | 2, after 6s | 2, after 6s         |

### Login session

With `accountName` + `password`, the connection can also close while `steam-session` is still authenticating. Upstream
only drops its reference to `_loginSession` on the next `logOn()` and never cancels it, so the old session keeps polling,
even over the next connection:

- **After `logOff()`**, the session's 30s timeout is handled as a `ServiceUnavailable` logon response, and the client
  logs back in.
- **After `logOff()` and a new `logOn()`**, that timeout disconnects the new logon, even if it has already succeeded. If
  the old login gets approved instead, its token replaces the new one, so the client can end up on the wrong account.
- **When a dropped connection is retried**, `logOn()` isn't involved, so `_performPasswordAuth()` would run again on the
  old session. If that session hadn't started yet, its `authenticated` event is handled twice. That sends two logon
  messages and starts two `_logonMsgTimeout` timers, but only the last one can be cleared. The other fires 5s later and
  disconnects the client that has just logged on, without a `disconnected` event. If the session had already started,
  `startWithCredentials()` throws and the retry is wasted.

So `_cleanupClosedConnection()`, which runs in all of these cases, cancels and deletes the session.

It only does that while `_logOnDetails.password` is set, which means password auth hasn't finished. Clients that are
logged on also have a login session, for web cookies. `cancelLoginAttempt()` starts a 2s timer that keeps the process
alive, so cancelling those too would delay the process exit after every `logOff()`.

### Known limitations

- `logOff()` called in the same tick as `logOn()` has no effect, because `logOn()` starts on the next tick.

## 8. Retry timers

`components/02-connection.js`, `_handleConnectionClose()`, `_handleConnectionTimeout()` and `_cancelReconnectTimers()`;
the `timeout` handlers in `components/connection_protocols/`; `components/09-logon.js`, `_doConnection()`;
`components/07-web.js`, `webLogOn()`; `components/apps.js`, `_resetChangelistUpdateTimer()`.

Retries before logon don't depend on `autoRelogin` and have no attempt limit, so while Steam or a proxy is down, every
bot keeps reconnecting. With many bots on one connection that adds up, and with password logons every retry can also
start a new login attempt. All of these retries now share steam-user's own `logOn` backoff: 1s, doubling up to 60s.

### Connection retries

- **Dropped before logon**: `_handleConnectionClose()` retried every second (since patch 7; upstream never got to retry).
  It now waits for the `logOn` backoff.
- **Connect timeout**: the `timeout` handlers doubled `_connectTimeout` (1s up to 10s) and reconnected immediately, so a
  CM that never answers was retried every 10s forever. `_handleConnectionTimeout()` keeps the immediate retries while
  the timeout can still grow, because slow proxies often just need a longer one. After a full 10s timeout, it's handled
  like a dropped connection: the CM is avoided for 2 minutes and the next attempt backs off.

Connection attempts per bot in the first 5 minutes of an outage:

| Outage                                 | Before | After |
| -------------------------------------- | ------ | ----- |
| Connections are refused or dropped     | ~300   | 10    |
| Connections time out                   | 33     | 13    |

The backoff is shared with the retries after `ServiceUnavailable`, `TryAnotherCM` and a missing logon response, so mixed
failures keep increasing the same delay. It starts over after a successful logon or a definitive answer from Steam (e.g.
a wrong password). `logOff()` cancels a pending retry, and `logOn()` replaces it with an immediate attempt. Neither resets
the delay, so the next failure continues from where it was.

The retry calls `_doConnection()` instead of `_enqueueLogonAttempt()`. The latter goes through `logOn(true)`, which
recreates `_ttlCache` and so forgets which CMs to avoid.

`_reconnectForCloseDuringAuthTimeout` is gone, also from `index.js`. Everything that cleared it resets the `logOn` backoff
too.

### Retries that outlived the connection

- **CM list request**: the retry was a plain `setTimeout` that nothing could cancel. `logOff()` followed by `logOn()`
  within 1s left it running, and it opened a second connection. It's now the `cmList` backoff, which
  `_cancelReconnectTimers()` cancels. It still waits 1s and gives up with an `error` after 10 attempts: it's limited, bots
  with the same connection settings share the request (patch 3), and backing off would delay that `error` from ~10s to
  ~4 minutes. It has its own name because a fixed 1s delay under `logOn` would reset that backoff.
- **`webLogOn()`**: if the request failed right after the client had disconnected, a retry was still queued. `webLogOn()`
  throws while logged off, and in a timer that's an unhandled rejection, which ends the process. It's no longer
  retried then; the next logon calls `webLogOn()` itself.
- **PICS changelist polling** (`enablePicsCache`): a request that was pending on disconnect timed out 10s later and
  restarted the polling timer. The client kept polling while logged off, which also kept the process alive after
  `logOff()`. Changing `enablePicsCache` or `changelistUpdateInterval` while logged off started it too. The timer now only
  starts while logged on, and every logon starts polling again.

### Checked and left as they are

| Timer                                                          | Why                                                                     |
| -------------------------------------------------------------- | ----------------------------------------------------------------------- |
| Relogon after a lost session (`_handleLogOff`, `autoRelogin`)  | 1s once per lost session. If it fails, the `logOn` backoff takes over.  |
| `ServiceUnavailable`, `TryAnotherCM`, missing logon response   | Already use the `logOn` backoff.                                        |
| `webLogOn()` while logged on                                   | Already backs off up to 60s, and is cancelled on disconnect.            |
| CDN downloads, CM pings, job and request timeouts              | They only fail the request, nothing is retried.                         |

The backoff has no random jitter, so bots that lose the same connection at the same moment also retry at the same moment.

## 9. Refresh token renewal

`components/09-logon.js`, `_handleLogOnResponse()`, case `EResult.OK`. Only affects `renewRefreshTokens: true`.

Upstream awaits `session.renewRefreshToken()` without catching errors, and calls `webLogOn()` and starts the heartbeats
after it. If Steam answers the renewal with an error (e.g. `ServiceUnavailable`), that's an unhandled rejection, which
ends the process.

- **A failed renewal** is now logged as `debug`, and the logon continues with the current token. The renewal isn't
  retried; the next `logOn()` with a refresh token tries again. Only the renewal itself is inside the `try`, so errors
  thrown by `refreshToken` event handlers aren't swallowed.
- **If the client disconnected during the renewal**, neither `webLogOn()` nor the heartbeats are started. `webLogOn()`
  throws without a `steamID`, which is the same unhandled rejection. Checking `steamID` isn't enough:
  - after a new logon it's set again. The old handler would start a second heartbeat interval, and the first one could
    no longer be cleared. So the connection must also still be the one from before the renewal.
  - after `logOff()` it stays set until Steam confirms, so `_loggingOff` is checked too.
- **A token that was renewed anyway** is still saved and emitted as `refreshToken` after a disconnect, because the old
  one is no longer valid.

## 10. Connection attempts

`components/09-logon.js`, `logOn()` and `_doConnection()`.

`logOff()` can't interrupt a logon that is waiting for its files or for the CM list. It sets `_connectionClosed`, which
`_doConnection()` checks once the list has arrived. But a `logOn()` right after `logOff()` clears that flag again, so both
logons carried on and each opened a connection. If the first list request failed, its retry opened the second one, and a
failure of a shared request (patch 3) counted twice towards the limit of 10 attempts.

`_connectionAttempt` holds a new object for every attempt. Code that waited compares it with its own and stops if it's no
longer the latest. It's replaced in two places:

- **At the start of `_doConnection()`**, which covers retries as well.
- **In `logOn()`, before it reads its files.** Otherwise the old attempt would still be the latest until the new logon
  gets to `_doConnection()`, and would connect if the list arrives in the meantime. `logOn()` also checks it after reading
  the files, for a `logOff()` and `logOn()` during that time.

`_connectionClosed` is still needed for a `logOff()` without another `logOn()`.
