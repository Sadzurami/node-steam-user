// Tests for the refresh token renewal patch (patch 9) on this fork. See docs/agents.md.

const assert = require('node:assert/strict');
const {afterEach, beforeEach, describe, it, mock} = require('node:test');
const SteamID = require('steamid');
const {LoginSession} = require('steam-session');
const WS13 = require('websocket13');

const EMsg = require('../enums/EMsg.js');
const EResult = require('../enums/EResult.js');
const {FakeWebSocket, advance, createClient, makeToken, settle} = require('./helpers.js');

const STEAM_ID = '76561198000000001';
const HEARTBEAT_SECONDS = 10;

describe('refresh token renewal', () => {
	const {WebSocket: originalWebSocket} = WS13;
	let sockets;
	let client;
	let debugMessages;
	let renewals;
	let getWebCookies;

	const countHeartbeats = (socket) => socket.sentEMsgs.filter(eMsg => eMsg == EMsg.ClientHeartBeat).length;

	// Logs on until the renewal is pending. `handled` settles once the logon response is fully handled.
	const logOn = async () => {
		client.logOn({refreshToken: makeToken(STEAM_ID)});
		await settle();
		sockets.at(-1).connect();
		await settle();
		client.steamID = new SteamID(STEAM_ID);
		const handled = client._handleLogOnResponse({eresult: EResult.OK, heartbeat_seconds: HEARTBEAT_SECONDS});
		return {socket: sockets.at(-1), renewal: renewals.at(-1), handled};
	};

	beforeEach(() => {
		sockets = FakeWebSocket.sockets = [];
		renewals = [];
		debugMessages = [];
		WS13.WebSocket = FakeWebSocket;
		mock.timers.enable({apis: ['setTimeout', 'setInterval']});
		mock.method(LoginSession.prototype, 'renewRefreshToken', function() {
			return new Promise((resolve, reject) => {
				renewals.push({
					succeed: (refreshToken) => {
						this.refreshToken = refreshToken;
						resolve(true);
					},
					skip: () => resolve(false),
					fail: () => reject(new Error('ServiceUnavailable'))
				});
			});
		});
		getWebCookies = mock.method(LoginSession.prototype, 'getWebCookies', async () => []);

		client = createClient({renewRefreshTokens: true});
		client.on('debug', message => debugMessages.push(message));
	});

	afterEach(() => {
		client._disconnect(true);
		WS13.WebSocket = originalWebSocket;
		mock.timers.reset();
		mock.restoreAll();
	});

	it('logs a failure and still starts webLogOn() and heartbeats', async () => {
		const {socket, renewal, handled} = await logOn();

		renewal.fail();
		await handled;
		await advance(HEARTBEAT_SECONDS * 1000);

		assert.ok(debugMessages.includes('Failed to renew refresh token: ServiceUnavailable'));
		assert.equal(getWebCookies.mock.callCount(), 1);
		assert.equal(countHeartbeats(socket), 1);
		assert.equal(client._logOnDetails.access_token, makeToken(STEAM_ID));
	});

	it('uses the new token, then starts webLogOn() and heartbeats', async () => {
		const onRefreshToken = mock.fn();
		client.on('refreshToken', onRefreshToken);
		const newToken = makeToken(STEAM_ID, {jti: 'new'});
		const {socket, renewal, handled} = await logOn();

		renewal.succeed(newToken);
		await handled;
		await advance(HEARTBEAT_SECONDS * 1000);

		assert.deepEqual(onRefreshToken.mock.calls.map(call => call.arguments), [[newToken]]);
		assert.equal(client._logOnDetails.access_token, newToken);
		assert.equal(getWebCookies.mock.callCount(), 1);
		assert.equal(countHeartbeats(socket), 1);
	});

	describe('when the client disconnects during the renewal', () => {
		// A heartbeat isn't sent while logged off, so look for the interval itself.
		const assertNothingStarted = (setInterval) => {
			assert.equal(getWebCookies.mock.callCount(), 0);
			assert.equal(setInterval.mock.callCount(), 0);
		};

		it('starts neither after a failure', async () => {
			const {renewal, handled} = await logOn();
			const setInterval = mock.method(global, 'setInterval');

			client._disconnect(true);
			renewal.fail();
			await handled;

			assertNothingStarted(setInterval);
		});

		it('starts neither after a success, but keeps the new token', async () => {
			const onRefreshToken = mock.fn();
			client.on('refreshToken', onRefreshToken);
			const newToken = makeToken(STEAM_ID, {jti: 'new'});
			const {renewal, handled} = await logOn();
			const setInterval = mock.method(global, 'setInterval');

			client._disconnect(true);
			renewal.succeed(newToken);
			await handled;

			assertNothingStarted(setInterval);
			// Steam invalidates the old token, so the next logon needs the new one.
			assert.deepEqual(onRefreshToken.mock.calls.map(call => call.arguments), [[newToken]]);
			assert.equal(client._logOnDetails.access_token, newToken);
		});

		it('starts neither while logOff() waits for Steam', async () => {
			const {renewal, handled} = await logOn();
			const setInterval = mock.method(global, 'setInterval');

			client.logOff();
			assert.ok(client.steamID);
			renewal.skip();
			await handled;

			assertNothingStarted(setInterval);
		});

		it('starts neither a second time after a new logon', async () => {
			const first = await logOn();
			client._disconnect(true);
			const second = await logOn();
			second.renewal.skip();
			await second.handled;

			first.renewal.skip();
			await first.handled;
			await advance(HEARTBEAT_SECONDS * 1000);

			assert.equal(sockets.length, 2);
			assert.equal(getWebCookies.mock.callCount(), 1);
			assert.equal(countHeartbeats(second.socket), 1);
		});
	});
});
