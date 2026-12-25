const ByteBuffer = require('bytebuffer');
const {SocksProxyAgent} = require('socks-proxy-agent');
const StdLib = require('@doctormckay/stdlib');
const SteamCrypto = require('@doctormckay/steam-crypto');

const EMsg = require('../enums/EMsg.js');
const EResult = require('../enums/EResult.js');

const SteamUserBase = require('./00-base.js');
const SteamUserEnums = require('./01-enums.js');

// [Local patch] Longest time to wait for a CM to connect, see docs/patches.md#8-retry-timers.
const MAX_CONNECT_TIMEOUT = 10000;

class SteamUserConnection extends SteamUserEnums {
	/**
	 * Handle the closure of our underlying connection.
	 * @param {BaseConnection} conn
	 * @protected
	 */
	_handleConnectionClose(conn) {
		let connPrefix = conn.connectionType[0] + conn.connectionId;

		// If the message queue is currently enabled, we need to enqueue processing of the connection close.
		// Otherwise we might handle the closed connection too early, e.g. before processing ClientLogOnResponse
		if (this._useMessageQueue) {
			this.emit('debug', `[${connPrefix}] Connection closed, but message queue is active. Enqueueing __CLOSE__`);
			this._incomingMessageQueue.push(['__CLOSE__', conn]);
			return;
		}

		this.emit('debug', `[${connPrefix}] Handling connection close`);
		if (this._loggingOff) {
			// We want to bail, so call _handleLogOff now (normally it's called at the end)
			this._handleLogOff(EResult.NoConnection, 'Logged off');
			return;
		}

		this._cleanupClosedConnection();

		if (!this.steamID) {
			// connection closed while connecting; reconnect

			if (this._lastChosenCM) {
				// Blacklist this CM from subsequent connection attempts
				this._ttlCache.add(`CM_DQ_${this._lastChosenCM.type}_${this._lastChosenCM.endpoint}`, 1, 1000 * 60 * 2);
			}

			// It's possible that we handle connection close before we fully handle a logon response. In that case, handling
			// the logon response resets the logOn backoff, which cancels this retry.
			// This isn't an issue in the reverse case, since a handled logon response will tear down the connection and
			// remove all listeners.
			// [Local patch] Back off instead of retrying every second, see docs/patches.md#8-retry-timers.
			this._exponentialBackoff('logOn', 1000, 60000).then(() => {
				// [Local patch] _cleanupClosedConnection() set these as if logOff() was called, which would stop the retry,
				// see docs/patches.md#7-logon-timers.
				this._connecting = true;
				this._connectionClosed = false;
				this._doConnection();
			});
		} else {
			// connection closed while we were connected; fire logoff
			this._handleLogOff(EResult.NoConnection, 'NoConnection');
		}
	}

	/**
	 * [Local patch] Handle a CM that didn't respond in time. Retry immediately while the timeout can still grow, then
	 * back off like for any other closed connection. See docs/patches.md#8-retry-timers.
	 * @param {BaseConnection} conn
	 * @protected
	 */
	_handleConnectionTimeout(conn) {
		if (this._connectTimeout >= MAX_CONNECT_TIMEOUT) {
			this._handleConnectionClose(conn);
			return;
		}

		this._connectTimeout = Math.min(this._connectTimeout * 2, MAX_CONNECT_TIMEOUT);
		this._doConnection();
	}

	_cleanupClosedConnection() {
		this._connecting = false;
		this._loggingOff = false;

		this._cancelReconnectTimers(true);
		clearInterval(this._heartbeatInterval);
		// [Local patch] Otherwise logOff() before the logon response logs back in, see docs/patches.md#7-logon-timers.
		clearTimeout(this._logonMsgTimeout);

		// [Local patch] Stop password auth that's still in progress, see docs/patches.md#login-session.
		if (this._loginSession && this._logOnDetails.password) {
			this._loginSession.cancelLoginAttempt();
			delete this._loginSession;
		}

		this._connectionClosed = true;

		this._incomingMessageQueue = []; // clear the incoming message queue. If we're disconnecting, we don't care about anything else in the queue.

		this._clearChangelistUpdateTimer();
	}

	_cancelReconnectTimers(dontClearBackoffTime) {
		this._resetExponentialBackoff('logOn', dontClearBackoffTime);
		this._resetExponentialBackoff('webLogOn', dontClearBackoffTime);
		// [Local patch] See docs/patches.md#8-retry-timers.
		this._resetExponentialBackoff('cmList', dontClearBackoffTime);
	}

	/**
	 * @param {boolean} [secure=true] - Whether the destination connection will use TLS (only matters for httpProxy)
	 * @returns {object|undefined}
	 * @protected
	 */
	_getProxyAgent(secure = true) {
		if (this.options.socksProxy && this.options.httpProxy) {
			throw new Error('Cannot specify both socksProxy and httpProxy options');
		}

		if (this.options.socksProxy) {
			// [Local patch] Upgrade to socks5h:// / socks4a:// so the proxy resolves hostnames (no DNS leak),
			// see docs/patches.md#4-socks-proxy-dns-leak.
			let proxyUrl = this.options.socksProxy.replace(/^socks5:\/\//i, 'socks5h://').replace(/^socks4:\/\//i, 'socks4a://');
			return new SocksProxyAgent(proxyUrl);
		}

		if (this.options.httpProxy) {
			return StdLib.HTTP.getProxyAgent(secure, this.options.httpProxy);
		}

		return undefined;
	}
}

// Handlers

SteamUserBase.prototype._handlerManager.add(EMsg.ChannelEncryptRequest, function(body) {
	if (!this._connection || !this._connection.stream) { // cannot begin login without a socket, abort
		return;
	}

	this._connection.stream.setTimeout(0);

	let protocol = body.readUint32();
	let universe = body.readUint32();
	let nonce = body.slice(body.offset, body.offset + 16).toBuffer();
	body.skip(16);

	this.emit('debug', `Channel encrypt request: protocol ${protocol}, universe ${universe}, nonce ${nonce.toString('hex')}, ${body.remaining()} remaining bytes`);

	let sessionKey = SteamCrypto.generateSessionKey(nonce);
	this._connection._tempSessionKey = sessionKey.plain;
	let keyCrc = StdLib.Hashing.crc32(sessionKey.encrypted);

	let encResp = ByteBuffer.allocate(4 + 4 + sessionKey.encrypted.length + 4 + 4, ByteBuffer.LITTLE_ENDIAN);
	encResp.writeUint32(protocol);
	encResp.writeUint32(sessionKey.encrypted.length); // key size
	encResp.append(sessionKey.encrypted);
	encResp.writeUint32(keyCrc);
	encResp.writeUint32(0);
	encResp.flip();

	this._send(EMsg.ChannelEncryptResponse, encResp);
	this._connection.stream.setTimeout(1000);
});

SteamUserBase.prototype._handlerManager.add(EMsg.ChannelEncryptResult, function(body) {
	this._connection.stream.setTimeout(0);

	let eresult = body.readUint32();
	if (eresult != EResult.OK) {
		this.emit('error', new Error('Encryption failed: ' + eresult));
		this._disconnect(true);
		return;
	}

	this._connection.sessionKey = this._connection._tempSessionKey;
	delete this._connection._tempSessionKey;

	this.emit('Encryption success; now logging on');
	this._sendLogOn();
});

module.exports = SteamUserConnection;
