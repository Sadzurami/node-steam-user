// Tests for the connection attempts patch (patch 10) on this fork. See docs/agents.md.

const assert = require('node:assert/strict');
const {afterEach, beforeEach, describe, it, mock} = require('node:test');
const WS13 = require('websocket13');

const {FakeWebSocket, advance, createClient, settle} = require('./helpers.js');

describe('connection attempts', () => {
	const {WebSocket: originalWebSocket} = WS13;
	let sockets;
	let client;
	let onError;

	// Replaces a method with one whose calls stay pending. Returns the calls, to be settled by the test.
	const holdCalls = (name) => {
		const calls = [];
		mock.method(client, name, () => new Promise((resolve, reject) => calls.push({resolve, reject})));
		return calls;
	};

	const logOn = async () => {
		client.logOn({anonymous: true});
		await settle();
	};

	beforeEach(() => {
		sockets = FakeWebSocket.sockets = [];
		onError = mock.fn();
		WS13.WebSocket = FakeWebSocket;
		mock.timers.enable({apis: ['setTimeout']});
		client = createClient();
		client.on('error', onError);
	});

	afterEach(() => {
		client._disconnect(true);
		WS13.WebSocket = originalWebSocket;
		mock.timers.reset();
		mock.restoreAll();
	});

	describe('logOff() and logOn() open one connection', () => {
		it('while the CM list request is pending', async () => {
			const list = await client._apiRequest();
			const requests = holdCalls('_apiRequest');
			await logOn();

			client.logOff();
			await logOn();
			requests.forEach(({resolve}) => resolve(list));
			await settle();

			assert.equal(sockets.length, 1);
		});

		it('when the CM list arrives while the new logon still reads its files', async () => {
			const list = await client._apiRequest();
			const requests = holdCalls('_apiRequest');
			await logOn();
			const reads = holdCalls('_readFiles');

			client.logOff();
			await logOn();
			requests.forEach(({resolve}) => resolve(list));
			await settle();
			assert.equal(sockets.length, 0);
			reads[0].resolve([]);
			await settle();

			assert.equal(sockets.length, 1);
		});

		it('while the first logon still reads its files', async () => {
			const reads = holdCalls('_readFiles');
			await logOn();

			client.logOff();
			await logOn();
			reads[0].resolve([]);
			await settle();
			assert.equal(sockets.length, 0);
			reads[1].resolve([]);
			await settle();

			assert.equal(sockets.length, 1);
		});

		it('when the first CM list request fails after the new logon connected', async () => {
			const list = await client._apiRequest();
			const requests = holdCalls('_apiRequest');
			await logOn();

			// Other connection settings, so the new logon doesn't share the first request.
			client.logOff();
			client.setOption('localAddress', `${client.options.localAddress}-other`);
			await logOn();
			assert.equal(requests.length, 2);
			requests[1].resolve(list);
			await settle();
			assert.equal(sockets.length, 1);
			requests[0].reject(new Error('HTTP error 503'));
			await settle();
			await advance(20_000);
			// Answer a retry, if there is one.
			requests.forEach(({resolve}) => resolve(list));
			await settle();

			assert.equal(sockets.length, 1);
			assert.equal(onError.mock.callCount(), 0);
		});
	});

	it('counts a failed CM list request once after logOff() and logOn()', async () => {
		const requests = holdCalls('_apiRequest');
		await logOn();

		client.logOff();
		await logOn();
		requests.forEach(({reject}) => reject(new Error('HTTP error 503')));
		await settle();

		assert.equal(client._getCmListAttempts, 1);
	});
});
