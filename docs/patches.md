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
