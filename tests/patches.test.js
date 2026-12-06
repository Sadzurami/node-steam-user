// Tests for the local patches on this fork. See docs/agents.md.

import {EventEmitter} from 'node:events';
import {createRequire} from 'node:module';
import {setImmediate} from 'node:timers/promises';

import {afterEach, describe, expect, it, vi} from 'vitest';

const require = createRequire(import.meta.url);
const SteamUser = require('../index.js');
const EMsg = require('../enums/EMsg.js');

describe('persona updates', () => {
	it('ignores persona updates without processing, caching, or emitting them', async () => {
		const {_handlerManager} = SteamUser.prototype;
		const client = {
			users: {},
			_processUserPersona: vi.fn().mockResolvedValue({gameid: '322330'}),
			_emitIdEvent: vi.fn(),
			_addAppToCache: vi.fn()
		};
		const body = {
			friends: [{friendid: '76561198000000000', gameid: '322330'}]
		};

		expect(_handlerManager.hasHandler(EMsg.ClientPersonaState)).toBe(true);
		_handlerManager.emit(client, EMsg.ClientPersonaState, body);
		await setImmediate();

		expect(client._processUserPersona).not.toHaveBeenCalled();
		expect(client.users).toEqual({});
		expect(client._emitIdEvent).not.toHaveBeenCalled();
		expect(client._addAppToCache).not.toHaveBeenCalled();
		expect(body.friends[0]).toEqual({
			friendid: '76561198000000000',
			gameid: '322330'
		});
	});
});

describe('repeated logon', () => {
	it.each([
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
	])('emits `$message` without changing login state', async ({message, ...state}) => {
		const client = Object.assign(new EventEmitter(), state);
		const onError = vi.fn();
		client.on('error', onError);

		SteamUser.prototype.logOn.call(client, {anonymous: true});
		await setImmediate();

		expect(onError).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({message}));
		expect(onError.mock.calls[0][0]).toBeInstanceOf(Error);
		expect(client.steamID).toBe(state.steamID);
		expect(client._connecting).toBe(state._connecting);
	});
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
			_ttlCache: {get: vi.fn(), getKeys: () => [], delete: vi.fn()},
			_connectionClosed: false,
			// The next failure is final, so steam-user emits `error` instead of scheduling a retry.
			_getCmListAttempts: 9,
			_cleanupClosedConnection: vi.fn(),
			_apiRequest: vi.fn(apiRequest),
			_getProxyAgent: () => {
				throw stop;
			}
		});
		client.on('error', vi.fn());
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
		vi.restoreAllMocks();
		vi.useRealTimers();
	});

	it('requests the list without steam-user per-instance caching', async () => {
		const client = createClient(respond(createList(1)));

		await connect(client);

		expect(client._apiRequest).toHaveBeenCalledExactlyOnceWith(
			'GET',
			'ISteamDirectory',
			'GetCMListForConnect',
			1,
			expect.objectContaining({cmtype: 'websockets', cellid: '0'})
		);
		expect(client._lastChosenCM?.endpoint).toBe('cm0:443');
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

		expect(first._apiRequest).toHaveBeenCalledOnce();
		expect(second._apiRequest).not.toHaveBeenCalled();
		expect(second._lastChosenCM?.endpoint).toBe('cm0:443');
	});

	it.each([
		{name: 'socks proxy', options: {socksProxy: 'socks5://a'}, other: {socksProxy: 'socks5://b'}},
		{name: 'http proxy', options: {httpProxy: 'http://a'}, other: {httpProxy: 'http://b'}},
		{name: 'proxy type', options: {socksProxy: 'socks5://a'}, other: {httpProxy: 'socks5://a'}},
		{name: 'local address', options: {localAddress: 'a'}, other: {localAddress: 'b'}},
		{name: 'cmtype', options: {protocol: WebSocket}, other: {protocol: TCP}}
	])('does not share lists between different $name', async ({options, other}) => {
		const localAddress = nextAddress();
		const first = createClient(respond(createList(1)), {localAddress, ...options});
		const second = createClient(respond(createList(1)), {localAddress, ...other});

		await connect(first);
		await connect(second);

		expect(first._apiRequest).toHaveBeenCalledOnce();
		expect(second._apiRequest).toHaveBeenCalledOnce();
	});

	it('does not share lists between different cell ids', async () => {
		const first = createClient(respond(createList(1)), {}, 1);
		const second = createClient(respond(createList(1)), {localAddress: first.options.localAddress}, 2);

		await connect(first);
		await connect(second);

		expect(second._apiRequest).toHaveBeenCalledOnce();
	});

	it('bumps wtd_load of the chosen CM so the next clients prefer other CMs', async () => {
		vi.spyOn(Math, 'random').mockReturnValue(0);
		const list = createList(10, 10.5, 50);
		const localAddress = nextAddress();
		const chosen = [];

		for (let index = 0; index < 4; index++) {
			const client = createClient(respond(list), {localAddress});
			await connect(client);
			chosen.push(client._lastChosenCM?.endpoint);
		}

		expect(chosen).toEqual(['cm0:443', 'cm1:443', 'cm0:443', 'cm1:443']);
		expect(list.response.serverlist['0'].wtd_load).toBe(30);
		expect(list.response.serverlist['1'].wtd_load).toBe(30.5);
		expect(list.response.serverlist['2'].wtd_load).toBe('50');
	});

	it('requests a new list after 1 minute', async () => {
		vi.useFakeTimers();
		const first = createClient(respond(createList(1)));
		const second = createClient(respond(createList(1)), {localAddress: first.options.localAddress});

		await connect(first);
		vi.advanceTimersByTime(59_999);
		await connect(second);
		expect(second._apiRequest).not.toHaveBeenCalled();

		vi.advanceTimersByTime(1);
		await connect(second);
		expect(second._apiRequest).toHaveBeenCalledOnce();
	});

	it.each([
		{name: 'failed requests', apiRequest: () => Promise.reject(new Error('HTTP error 429')), error: 'HTTP error 429'},
		{name: 'empty lists', apiRequest: respond({response: {serverlist: {}}}), error: 'No Steam servers available'},
		{name: 'missing lists', apiRequest: respond({response: {}}), error: 'No Steam servers available'}
	])('does not cache $name and keeps steam-user error handling', async ({apiRequest, error}) => {
		const first = createClient(apiRequest);
		const onError = vi.fn();
		first.on('error', onError);
		const second = createClient(respond(createList(1)), {localAddress: first.options.localAddress});

		await connect(first);
		await connect(second);

		expect(onError).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({message: error}));
		expect(first._cleanupClosedConnection).toHaveBeenCalledOnce();
		expect(second._apiRequest).toHaveBeenCalledOnce();
		expect(second._lastChosenCM?.endpoint).toBe('cm0:443');
	});
});
