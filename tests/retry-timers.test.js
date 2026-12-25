// Tests for the retry timers patch (patch 8) on this fork. See docs/agents.md.

const assert = require('node:assert/strict');
const {EventEmitter} = require('node:events');
const {afterEach, beforeEach, describe, it, mock} = require('node:test');
const SteamID = require('steamid');
const {LoginSession} = require('steam-session');
const WS13 = require('websocket13');

const TCPConnection = require('../components/connection_protocols/tcp.js');
const EResult = require('../enums/EResult.js');
const {FakeWebSocket, advance, assertErrorCall, createClient, settle} = require('./helpers.js');

const BACKOFF_DELAYS = [1000, 2000, 4000, 8000, 16_000, 32_000, 60_000, 60_000];

describe('retry timers', () => {
	const {WebSocket: originalWebSocket} = WS13;
	let sockets;
	let clients;
	let onError;

	const create = (options) => {
		const client = createClient(options);
		client.on('error', onError);
		clients.push(client);
		return client;
	};

	const logOn = async (client) => {
		client.logOn({anonymous: true});
		await settle();
	};

	// Asserts that the next socket opens after exactly `ms`.
	const assertRetriesAfter = async (ms) => {
		const count = sockets.length;
		await advance(ms - 1);
		assert.equal(sockets.length, count, `retried before ${ms} ms`);
		await advance(1);
		assert.equal(sockets.length, count + 1, `did not retry after ${ms} ms`);
	};

	const setLoggedOn = (client) => {
		client.steamID = new SteamID('76561198000000001');
		client._connection = {send() {}, end() {}};
	};

	beforeEach(() => {
		sockets = FakeWebSocket.sockets = [];
		clients = [];
		onError = mock.fn();
		WS13.WebSocket = FakeWebSocket;
		mock.timers.enable({apis: ['setTimeout']});
	});

	afterEach(() => {
		clients.forEach(client => client._disconnect(true));
		WS13.WebSocket = originalWebSocket;
		mock.timers.reset();
		mock.restoreAll();
	});

	describe('connection dropped before logon', () => {
		for (const autoRelogin of [true, false]) {
			it(`backs off up to 60s (autoRelogin: ${autoRelogin})`, async () => {
				await logOn(create({autoRelogin}));

				for (const delay of BACKOFF_DELAYS) {
					sockets.at(-1).drop();
					await assertRetriesAfter(delay);
				}
				assert.equal(onError.mock.callCount(), 0);
			});
		}

		it('backs off when the connection drops after the logon message is sent', async () => {
			await logOn(create());

			for (const delay of BACKOFF_DELAYS.slice(0, 4)) {
				sockets.at(-1).connect();
				await settle();
				sockets.at(-1).drop();
				await assertRetriesAfter(delay);
			}
		});

		it('starts over after a successful logon', async () => {
			const client = create();
			await logOn(client);
			for (const delay of BACKOFF_DELAYS.slice(0, 4)) {
				sockets.at(-1).drop();
				await assertRetriesAfter(delay);
			}

			sockets.at(-1).connect();
			await settle();
			client.steamID = new SteamID('[a:1:1]');
			await client._handleLogOnResponse({eresult: EResult.OK, heartbeat_seconds: 10});

			sockets.at(-1).drop();
			await assertRetriesAfter(1000);
			sockets.at(-1).drop();
			await assertRetriesAfter(2000);
		});

		it('keeps avoiding the CM that dropped the connection', async () => {
			const client = create();
			await logOn(client);
			const {endpoint} = client._lastChosenCM;

			sockets[0].drop();
			await assertRetriesAfter(1000);

			assert.notEqual(client._lastChosenCM.endpoint, endpoint);
		});

		it('stops when logOff() is called during a longer wait', async () => {
			const client = create();
			await logOn(client);
			for (const delay of BACKOFF_DELAYS.slice(0, 4)) {
				sockets.at(-1).drop();
				await assertRetriesAfter(delay);
			}
			sockets.at(-1).drop();
			await advance(5000);
			const count = sockets.length;

			client.logOff();
			await advance(120_000);

			assert.equal(sockets.length, count);
		});

		it('connects right away, and only once, when logOn() is called during the wait', async () => {
			const client = create();
			await logOn(client);
			for (const delay of BACKOFF_DELAYS.slice(0, 4)) {
				sockets.at(-1).drop();
				await assertRetriesAfter(delay);
			}
			sockets.at(-1).drop();
			await advance(5000);
			const count = sockets.length;

			await logOn(client);
			assert.equal(sockets.length, count + 1);
			await advance(120_000);

			assert.equal(sockets.length, count + 1);
			assert.equal(onError.mock.callCount(), 0);
		});
	});

	describe('connect timeout', () => {
		const timeOut = async (socket) => {
			await advance(socket.timeoutMs);
			socket.emit('timeout');
			await settle();
		};

		it('retries immediately while the timeout grows, then backs off', async () => {
			await logOn(create());

			for (const timeoutMs of [1000, 2000, 4000, 8000]) {
				const count = sockets.length;
				assert.equal(sockets.at(-1).timeoutMs, timeoutMs);
				await timeOut(sockets.at(-1));
				assert.equal(sockets.length, count + 1);
			}

			for (const delay of BACKOFF_DELAYS) {
				assert.equal(sockets.at(-1).timeoutMs, 10_000);
				await timeOut(sockets.at(-1));
				await assertRetriesAfter(delay);
			}
			assert.equal(onError.mock.callCount(), 0);
		});

		it('stops when logOff() is called during the wait', async () => {
			const client = create();
			await logOn(client);
			client._connectTimeout = 10_000;
			await timeOut(sockets[0]);

			client.logOff();
			await advance(120_000);

			assert.equal(sockets.length, 1);
		});

		it('is handled the same way for TCP', () => {
			const client = create();
			const handleConnectionTimeout = mock.method(client, '_handleConnectionTimeout', () => {});
			const connection = Object.assign(Object.create(TCPConnection.prototype), {
				user: client,
				connectionType: 'TCP',
				stream: Object.assign(new EventEmitter(), {end() {}, destroy: mock.fn()})
			});
			connection._setupStream();

			connection.stream.emit('timeout');

			assert.equal(connection.stream.destroy.mock.callCount(), 1);
			assert.deepEqual(handleConnectionTimeout.mock.calls.map(call => call.arguments), [[connection]]);
		});
	});

	describe('CM list request', () => {
		it('still gives up with an error after 10 attempts, 1s apart', async () => {
			const client = create();
			client._apiRequest = mock.fn(async () => {
				throw new Error('HTTP error 503');
			});

			await logOn(client);
			await advance(8999);
			assert.equal(client._apiRequest.mock.callCount(), 9);
			assert.equal(onError.mock.callCount(), 0);
			await advance(1);

			assert.equal(client._apiRequest.mock.callCount(), 10);
			assertErrorCall(onError, 'HTTP error 503');
		});

		it('is not repeated after logOff()', async () => {
			const client = create();
			client._apiRequest = mock.fn(async () => {
				throw new Error('HTTP error 503');
			});
			await logOn(client);

			client.logOff();
			await advance(20_000);

			assert.equal(client._apiRequest.mock.callCount(), 1);
		});

		it('does not open a second connection after logOff() and logOn() during the wait', async () => {
			const client = create();
			const {_apiRequest: getCmList} = client;
			client._apiRequest = async () => {
				throw new Error('HTTP error 503');
			};
			await logOn(client);
			client._apiRequest = getCmList;

			await advance(500);
			client.logOff();
			await logOn(client);
			await advance(20_000);

			assert.equal(sockets.length, 1);
		});
	});

	describe('webLogOn()', () => {
		let rejectCookies;

		const startWebLogOn = () => {
			const encode = obj => Buffer.from(JSON.stringify(obj)).toString('base64url');
			const payload = {iss: 'steam', sub: '76561198000000001', aud: ['client', 'web', 'renew', 'derive']};
			const client = create();
			setLoggedOn(client);
			client._logOnDetails = {access_token: `${encode({alg: 'EdDSA', typ: 'JWT'})}.${encode(payload)}.sig`};
			client.webLogOn();
			// Only retries are counted. A real one would throw while logged off, as an unhandled rejection.
			return {client, retry: mock.method(client, 'webLogOn', () => {})};
		};

		beforeEach(() => {
			mock.method(LoginSession.prototype, 'getWebCookies', () => new Promise((resolve, reject) => {
				rejectCookies = reject;
			}));
		});

		it('is retried while logged on', async () => {
			const {retry} = startWebLogOn();

			rejectCookies(new Error('ServiceUnavailable'));
			await settle();
			await advance(1000);

			assert.equal(retry.mock.callCount(), 1);
		});

		it('is not retried when it fails after the client disconnected', async () => {
			const {client, retry} = startWebLogOn();

			client._disconnect(true);
			rejectCookies(new Error('ServiceUnavailable'));
			await settle();
			await advance(120_000);

			assert.equal(retry.mock.callCount(), 0);
		});
	});

	describe('PICS changelist polling', () => {
		const options = {enablePicsCache: true, changelistUpdateInterval: 5000};

		it('continues after a failed request while logged on', async () => {
			const client = create(options);
			const getProductChanges = mock.method(client, 'getProductChanges', async () => {
				throw new Error('Request timed out');
			});
			setLoggedOn(client);

			client._getChangelistUpdate();
			await settle();
			await advance(10_000);

			assert.equal(getProductChanges.mock.callCount(), 3);
		});

		it('stops when a request fails after the client disconnected', async () => {
			const client = create(options);
			const getProductChanges = mock.method(client, 'getProductChanges');
			setLoggedOn(client);

			client._getChangelistUpdate();
			await settle();
			client._disconnect(true);
			await advance(120_000);

			assert.equal(getProductChanges.mock.callCount(), 1);
		});

		it('does not start when the interval is changed while logged off', async () => {
			const client = create(options);
			const getProductChanges = mock.method(client, 'getProductChanges');

			client.setOption('changelistUpdateInterval', 1000);
			await advance(20_000);

			assert.equal(getProductChanges.mock.callCount(), 0);
		});
	});
});
