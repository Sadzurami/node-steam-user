// Tests for the local patches on this fork. See docs/agents.md.

const assert = require('node:assert/strict');
const {EventEmitter} = require('node:events');
const {afterEach, describe, it, mock} = require('node:test');
const {setImmediate} = require('node:timers/promises');

const SteamUser = require('../index.js');
const EMsg = require('../enums/EMsg.js');

const assertErrorCall = (fn, message) => {
	assert.equal(fn.mock.callCount(), 1);
	assert.equal(fn.mock.calls[0].arguments.length, 1);
	const [error] = fn.mock.calls[0].arguments;
	assert.ok(error instanceof Error);
	assert.equal(error.message, message);
};

describe('persona updates', () => {
	it('ignores persona updates without processing, caching, or emitting them', async () => {
		const {_handlerManager} = SteamUser.prototype;
		const client = {
			users: {},
			_processUserPersona: mock.fn(async () => ({gameid: '322330'})),
			_emitIdEvent: mock.fn(),
			_addAppToCache: mock.fn()
		};
		const body = {
			friends: [{friendid: '76561198000000000', gameid: '322330'}]
		};

		assert.equal(_handlerManager.hasHandler(EMsg.ClientPersonaState), true);
		_handlerManager.emit(client, EMsg.ClientPersonaState, body);
		await setImmediate();

		assert.equal(client._processUserPersona.mock.callCount(), 0);
		assert.deepEqual(client.users, {});
		assert.equal(client._emitIdEvent.mock.callCount(), 0);
		assert.equal(client._addAppToCache.mock.callCount(), 0);
		assert.deepEqual(body.friends[0], {
			friendid: '76561198000000000',
			gameid: '322330'
		});
	});
});

describe('repeated logon', () => {
	for (const {message, ...state} of [
		{
			steamID: '76561198000000000',
			_connecting: false,
			message: 'Already logged on, cannot log on again'
		},
		{
			steamID: null,
			_connecting: true,
			message: 'Already attempting to log on, cannot log on again'
		},
		{
			steamID: '76561198000000000',
			_connecting: true,
			message: 'Already logged on, cannot log on again'
		}
	]) {
		it(`emits \`${message}\` without changing login state (connecting: ${state._connecting})`, async () => {
			const client = Object.assign(new EventEmitter(), state);
			const onError = mock.fn();
			client.on('error', onError);

			SteamUser.prototype.logOn.call(client, {anonymous: true});
			await setImmediate();

			assertErrorCall(onError, message);
			assert.equal(client.steamID, state.steamID);
			assert.equal(client._connecting, state._connecting);
		});
	}
});

const respond = (value) => () => Promise.resolve(value);

describe('shared CM list cache', () => {
	const {_doConnection} = SteamUser.prototype;
	const {WebSocket, TCP} = SteamUser.EConnectionProtocol;

	// The WebSocket connection calls `_getProxyAgent` before opening a socket, so throwing there stops `_doConnection`
	// right after a CM is chosen.
	const stop = new Error('stop before opening a socket');
	let addressId = 0;
	// A unique local address isolates each test's entries in the process-wide cache.
	const nextAddress = () => `test-${++addressId}`;

	const createList = (...loads) => ({
		response: {
			serverlist: Object.fromEntries(
				loads.map((load, index) => [
					String(index),
					{endpoint: `cm${index}:443`, type: 'websockets', realm: 'steamglobal', wtd_load: String(load)}
				])
			)
		}
	});

	const createClient = (apiRequest, options = {}, cellId) => {
		const client = Object.assign(new EventEmitter(), {
			options: {protocol: WebSocket, localAddress: nextAddress(), ...options},
			_logOnDetails: {cell_id: cellId},
			_ttlCache: {get: mock.fn(), getKeys: () => [], delete: mock.fn()},
			_connectionClosed: false,
			// The next failure is final, so steam-user emits `error` instead of scheduling a retry.
			_getCmListAttempts: 9,
			_cleanupClosedConnection: mock.fn(),
			_apiRequest: mock.fn(apiRequest),
			_getProxyAgent: () => {
				throw stop;
			}
		});
		client.on('error', () => {});
		return client;
	};

	const connect = async (client) => {
		try {
			await _doConnection.call(client);
		} catch (error) {
			if (error !== stop) {
				throw error;
			}
		}
	};

	afterEach(() => {
		mock.restoreAll();
		mock.timers.reset();
	});

	it('requests the list without steam-user per-instance caching', async () => {
		const client = createClient(respond(createList(1)));

		await connect(client);

		assert.equal(client._apiRequest.mock.callCount(), 1);
		const args = client._apiRequest.mock.calls[0].arguments;
		// Upstream passes a 6th argument, a per-instance cache TTL.
		assert.equal(args.length, 5);
		const [method, iface, name, version, query] = args;
		assert.deepEqual([method, iface, name, version], ['GET', 'ISteamDirectory', 'GetCMListForConnect', 1]);
		assert.equal(query.cmtype, 'websockets');
		assert.equal(query.cellid, '0');
		assert.equal(client._lastChosenCM?.endpoint, 'cm0:443');
	});

	it('shares one in-flight request between clients with the same connection and query', async () => {
		let resolve;
		const promise = new Promise((res) => {
			resolve = res;
		});
		const first = createClient(() => promise);
		const second = createClient(respond(createList(1)), {localAddress: first.options.localAddress});

		const connections = [connect(first), connect(second)];
		resolve(createList(1));
		await Promise.all(connections);

		assert.equal(first._apiRequest.mock.callCount(), 1);
		assert.equal(second._apiRequest.mock.callCount(), 0);
		assert.equal(second._lastChosenCM?.endpoint, 'cm0:443');
	});

	for (const {name, options, other} of [
		{name: 'socks proxy', options: {socksProxy: 'socks5://a'}, other: {socksProxy: 'socks5://b'}},
		{name: 'http proxy', options: {httpProxy: 'http://a'}, other: {httpProxy: 'http://b'}},
		{name: 'proxy type', options: {socksProxy: 'socks5://a'}, other: {httpProxy: 'socks5://a'}},
		{name: 'local address', options: {localAddress: 'a'}, other: {localAddress: 'b'}},
		{name: 'cmtype', options: {protocol: WebSocket}, other: {protocol: TCP}}
	]) {
		it(`does not share lists between different ${name}`, async () => {
			const localAddress = nextAddress();
			const first = createClient(respond(createList(1)), {localAddress, ...options});
			const second = createClient(respond(createList(1)), {localAddress, ...other});

			await connect(first);
			await connect(second);

			assert.equal(first._apiRequest.mock.callCount(), 1);
			assert.equal(second._apiRequest.mock.callCount(), 1);
		});
	}

	it('does not share lists between different cell ids', async () => {
		const first = createClient(respond(createList(1)), {}, 1);
		const second = createClient(respond(createList(1)), {localAddress: first.options.localAddress}, 2);

		await connect(first);
		await connect(second);

		assert.equal(second._apiRequest.mock.callCount(), 1);
	});

	it('bumps wtd_load of the chosen CM so the next clients prefer other CMs', async () => {
		mock.method(Math, 'random', () => 0);
		const list = createList(10, 10.5, 50);
		const localAddress = nextAddress();
		const chosen = [];

		for (let index = 0; index < 4; index++) {
			const client = createClient(respond(list), {localAddress});
			await connect(client);
			chosen.push(client._lastChosenCM?.endpoint);
		}

		assert.deepEqual(chosen, ['cm0:443', 'cm1:443', 'cm0:443', 'cm1:443']);
		assert.equal(list.response.serverlist['0'].wtd_load, 30);
		assert.equal(list.response.serverlist['1'].wtd_load, 30.5);
		assert.equal(list.response.serverlist['2'].wtd_load, '50');
	});

	it('requests a new list after 1 minute', async () => {
		mock.timers.enable({apis: ['setTimeout']});
		const first = createClient(respond(createList(1)));
		const second = createClient(respond(createList(1)), {localAddress: first.options.localAddress});

		await connect(first);
		mock.timers.tick(59_999);
		await connect(second);
		assert.equal(second._apiRequest.mock.callCount(), 0);

		mock.timers.tick(1);
		await connect(second);
		assert.equal(second._apiRequest.mock.callCount(), 1);
	});

	for (const {name, apiRequest, error} of [
		{name: 'failed requests', apiRequest: () => Promise.reject(new Error('HTTP error 429')), error: 'HTTP error 429'},
		{name: 'empty lists', apiRequest: respond({response: {serverlist: {}}}), error: 'No Steam servers available'},
		{name: 'missing lists', apiRequest: respond({response: {}}), error: 'No Steam servers available'}
	]) {
		it(`does not cache ${name} and keeps steam-user error handling`, async () => {
			const first = createClient(apiRequest);
			const onError = mock.fn();
			first.on('error', onError);
			const second = createClient(respond(createList(1)), {localAddress: first.options.localAddress});

			await connect(first);
			await connect(second);

			assertErrorCall(onError, error);
			assert.equal(first._cleanupClosedConnection.mock.callCount(), 1);
			assert.equal(second._apiRequest.mock.callCount(), 1);
			assert.equal(second._lastChosenCM?.endpoint, 'cm0:443');
		});
	}
});
