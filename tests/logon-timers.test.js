// Tests for the logon timers patch (patch 7) on this fork. See docs/agents.md.

const assert = require('node:assert/strict');
const {EventEmitter} = require('node:events');
const {afterEach, beforeEach, describe, it, mock} = require('node:test');
const {setImmediate} = require('node:timers/promises');
const {LoginSession} = require('steam-session');
const WS13 = require('websocket13');

const SteamUser = require('../index.js');
const EMsg = require('../enums/EMsg.js');

const PROTO_MASK = 0x80000000;

let sockets;

// Stands in for websocket13's WebSocket. Tests decide when it connects or fails.
class FakeWebSocket extends EventEmitter {
	constructor() {
		super();
		this.state = WS13.State.Connecting;
		this.sentEMsgs = [];
		sockets.push(this);
	}

	setTimeout() {}

	send(data) {
		this.sentEMsgs.push((data.readUInt32LE(0) & ~PROTO_MASK) >>> 0);
	}

	disconnect() {
		this.state = WS13.State.Closed;
	}

	connect() {
		this.state = WS13.State.Connected;
		this.emit('connected');
	}

	drop() {
		const wasConnected = this.state == WS13.State.Connected;
		this.state = WS13.State.Closed;
		if (wasConnected) {
			this.emit('disconnected', WS13.StatusCode.AbnormalTermination, '', false);
		} else {
			this.emit('error', new Error('connect ECONNREFUSED'));
		}
	}
}

const settle = async () => {
	for (let i = 0; i < 5; i++) {
		await setImmediate();
	}
};

// Ticks in small steps, so that timers scheduled from promise callbacks start at the right time.
const advance = async (ms) => {
	for (let elapsed = 0; elapsed < ms; elapsed += 100) {
		mock.timers.tick(Math.min(100, ms - elapsed));
		await settle();
	}
};

const countLogons = (socket) => socket.sentEMsgs.filter(eMsg => eMsg == EMsg.ClientLogon).length;

describe('logon timers', () => {
	const {WebSocket: originalWebSocket} = WS13;
	let addressId = 0;
	let onError;

	const logOn = async (options, details = {anonymous: true}) => {
		const client = new SteamUser({
			dataDirectory: null,
			protocol: SteamUser.EConnectionProtocol.WebSocket,
			// A unique local address isolates each test's entries in the process-wide CM list cache.
			localAddress: `logon-timers-${++addressId}`,
			...options
		});
		client._apiRequest = async () => ({
			response: {
				serverlist: {
					0: {endpoint: 'cm0:443', type: 'websockets', realm: 'steamglobal', wtd_load: '1'},
					1: {endpoint: 'cm1:443', type: 'websockets', realm: 'steamglobal', wtd_load: '2'}
				}
			}
		});
		client.on('error', onError);

		client.logOn(details);
		await settle();
		assert.equal(sockets.length, 1);
		return client;
	};

	beforeEach(() => {
		sockets = [];
		onError = mock.fn();
		WS13.WebSocket = FakeWebSocket;
		mock.timers.enable({apis: ['setTimeout']});
	});

	afterEach(() => {
		WS13.WebSocket = originalWebSocket;
		mock.timers.reset();
		mock.restoreAll();
		assert.equal(onError.mock.callCount(), 0);
	});

	for (const autoRelogin of [true, false]) {
		describe(`autoRelogin: ${autoRelogin}`, () => {
			it('does not log back in after logOff() while the logon response is pending', async () => {
				const client = await logOn({autoRelogin});
				sockets[0].connect();
				await settle();
				assert.equal(countLogons(sockets[0]), 1);

				client.logOff();
				await advance(20_000);

				assert.equal(sockets.length, 1);
				assert.equal(client._connecting, false);
			});

			it('retries after 1s when dropped before the socket connects', async () => {
				const client = await logOn({autoRelogin});

				sockets[0].drop();
				await advance(999);
				assert.equal(sockets.length, 1);
				await advance(1);
				assert.equal(sockets.length, 2);
				assert.equal(client._connecting, true);

				sockets[1].connect();
				await settle();
				assert.equal(countLogons(sockets[1]), 1);
			});

			it('retries once, after 1s, when dropped after the logon message is sent', async () => {
				await logOn({autoRelogin});
				sockets[0].connect();
				await settle();
				assert.equal(countLogons(sockets[0]), 1);

				sockets[0].drop();
				await advance(999);
				assert.equal(sockets.length, 1);
				await advance(1);
				assert.equal(sockets.length, 2);

				// The dropped connection's logon timeout must not interrupt the retry.
				await advance(20_000);
				assert.equal(sockets.length, 2);
			});

			it('does not retry a dropped connection after logOff() during the 1s wait', async () => {
				const client = await logOn({autoRelogin});

				sockets[0].drop();
				await advance(500);
				client.logOff();
				await advance(20_000);

				assert.equal(sockets.length, 1);
			});

			it('logs on again after 6s when the logon response never arrives', async () => {
				await logOn({autoRelogin});
				sockets[0].connect();
				await settle();

				await advance(5_999);
				assert.equal(sockets.length, 1);
				await advance(1);
				assert.equal(sockets.length, 2);

				await advance(20_000);
				assert.equal(sockets.length, 2);
			});
		});
	}

	describe('password auth', () => {
		const makeToken = (steamId) => {
			const encode = obj => Buffer.from(JSON.stringify(obj)).toString('base64url');
			const payload = {iss: 'steam', sub: steamId, aud: ['client', 'web', 'renew', 'derive']};
			return `${encode({alg: 'EdDSA', typ: 'JWT'})}.${encode(payload)}.sig`;
		};
		const firstToken = makeToken('76561198000000001');
		const secondToken = makeToken('76561198000000002');

		// Each started login session takes the next outcome. Like in steam-session, cancelling it prevents the outcome.
		const mockSessions = (...outcomes) => {
			const sessions = [];
			const timers = new Map();
			mock.method(LoginSession.prototype, 'startWithCredentials', function() {
				const {event, after, refreshToken} = outcomes[sessions.length];
				sessions.push(this);
				timers.set(this, setTimeout(() => {
					this.refreshToken = refreshToken;
					this.emit(event);
				}, after));
				return new Promise(() => {});
			});
			mock.method(LoginSession.prototype, 'cancelLoginAttempt', function() {
				clearTimeout(timers.get(this));
				return true;
			});
			return sessions;
		};

		const startPasswordAuth = async () => {
			const client = await logOn({}, {accountName: 'first', password: 'password'});
			const refreshTokens = [];
			client.on('refreshToken', token => refreshTokens.push(token));
			sockets[0].connect();
			await settle();
			return {client, refreshTokens};
		};

		it('starts a new login session when the connection is dropped', async () => {
			const sessions = mockSessions(
				{event: 'authenticated', after: 3000, refreshToken: firstToken},
				{event: 'authenticated', after: 100, refreshToken: firstToken}
			);
			const {refreshTokens} = await startPasswordAuth();

			sockets[0].drop();
			await advance(1000);
			assert.equal(sockets.length, 2);
			sockets[1].connect();
			await advance(4000);

			assert.equal(sessions.length, 2);
			assert.notEqual(sessions[1], sessions[0]);
			// A second logon would leak a logon timeout that later ends the logged-on session.
			assert.deepEqual(refreshTokens, [firstToken]);
			assert.equal(countLogons(sockets[1]), 1);
		});

		it('does not log back in after logOff() when the login session would time out', async () => {
			mockSessions({event: 'timeout', after: 30_000});
			const {client} = await startPasswordAuth();

			client.logOff();
			await advance(40_000);

			assert.equal(sockets.length, 1);
		});

		it('ignores the previous login session after logOff() and logOn() with another account', async () => {
			mockSessions(
				{event: 'authenticated', after: 3000, refreshToken: firstToken},
				{event: 'authenticated', after: 100, refreshToken: secondToken}
			);
			const {client, refreshTokens} = await startPasswordAuth();

			client.logOff();
			client.logOn({accountName: 'second', password: 'password'});
			await settle();
			assert.equal(sockets.length, 2);
			sockets[1].connect();
			await advance(4000);

			assert.deepEqual(refreshTokens, [secondToken]);
			assert.equal(client._logOnDetails.access_token, secondToken);
			assert.equal(countLogons(sockets[1]), 1);
		});

		it('keeps the login session of a client that is not in password auth', async () => {
			const cancel = mock.method(LoginSession.prototype, 'cancelLoginAttempt', () => true);
			const client = await logOn();
			client._getLoginSession();

			client.logOff();

			// Cancelling starts a 2s timer in steam-session, which would delay the process exit after every logOff().
			assert.equal(cancel.mock.callCount(), 0);
		});
	});
});
