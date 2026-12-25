// Shared helpers for the tests of this fork's local patches. See docs/agents.md.

const assert = require('node:assert/strict');
const {EventEmitter} = require('node:events');
const {mock} = require('node:test');
const {setImmediate} = require('node:timers/promises');
const WS13 = require('websocket13');

const SteamUser = require('../index.js');

const PROTO_MASK = 0x80000000;

let addressId = 0;

exports.assertErrorCall = (fn, message) => {
	assert.equal(fn.mock.callCount(), 1);
	assert.equal(fn.mock.calls[0].arguments.length, 1);
	const [error] = fn.mock.calls[0].arguments;
	assert.ok(error instanceof Error);
	assert.equal(error.message, message);
};

// An unsigned refresh token without `exp`, so it never counts as expired.
exports.makeToken = (steamId, claims) => {
	const encode = obj => Buffer.from(JSON.stringify(obj)).toString('base64url');
	const payload = {iss: 'steam', sub: steamId, aud: ['client', 'web', 'renew', 'derive'], ...claims};
	return `${encode({alg: 'EdDSA', typ: 'JWT'})}.${encode(payload)}.sig`;
};

// Stands in for websocket13's WebSocket. Tests decide when it connects or fails.
exports.FakeWebSocket = class FakeWebSocket extends EventEmitter {
	// Every socket opened so far. Tests replace this array before each test.
	static sockets = [];

	constructor() {
		super();
		this.state = WS13.State.Connecting;
		this.sentEMsgs = [];
		this.timeoutMs = 0;
		FakeWebSocket.sockets.push(this);
	}

	setTimeout(timeoutMs) {
		this.timeoutMs = timeoutMs;
	}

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
};

const settle = exports.settle = async () => {
	for (let i = 0; i < 5; i++) {
		await setImmediate();
	}
};

// Ticks in small steps, so that timers scheduled from promise callbacks start at the right time.
exports.advance = async (ms) => {
	for (let elapsed = 0; elapsed < ms; elapsed += 100) {
		mock.timers.tick(Math.min(100, ms - elapsed));
		await settle();
	}
};

// A real client that gets its CM list from a stub.
exports.createClient = (options) => {
	const client = new SteamUser({
		dataDirectory: null,
		protocol: SteamUser.EConnectionProtocol.WebSocket,
		// A unique local address isolates each client's entries in the process-wide CM list cache.
		localAddress: `test-client-${++addressId}`,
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
	return client;
};
