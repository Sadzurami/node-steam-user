// Tests for the refresh token expiry check (patch 6) on this fork. See docs/agents.md.

const assert = require('node:assert/strict');
const {EventEmitter} = require('node:events');
const {describe, it, mock} = require('node:test');
const {setImmediate} = require('node:timers/promises');

const SteamUser = require('../index.js');
const {assertErrorCall} = require('./helpers.js');

const STEAM_ID = '76561198000000000';
const MESSAGE = 'Refresh token is expired';

function makeToken(expiresInSeconds) {
	const encode = obj => Buffer.from(JSON.stringify(obj)).toString('base64url');
	const payload = {
		iss: 'steam',
		sub: STEAM_ID,
		aud: ['client', 'web', 'renew', 'derive'],
		exp: Math.floor(Date.now() / 1000) + expiresInSeconds
	};
	return `${encode({alg: 'EdDSA', typ: 'JWT'})}.${encode(payload)}.sig`;
}

function makeClient(extra = {}) {
	return Object.assign(new EventEmitter(), {
		steamID: null,
		_connecting: false,
		options: {},
		_cancelReconnectTimers() {},
		_initProperties() {},
		_warn() {},
		// Logon got past the expiry check; stop here.
		_readFiles: mock.fn(() => new Promise(() => {}))
	}, extra);
}

describe('refresh token expiry', () => {
	for (const [label, expiresIn] of [['expired', -60], ['expiring within 10 minutes', 9 * 60]]) {
		it(`emits Expired for a token that is ${label}`, async () => {
			const client = makeClient();
			const onError = mock.fn();
			client.on('error', onError);

			SteamUser.prototype.logOn.call(client, {refreshToken: makeToken(expiresIn)});
			await setImmediate();

			assertErrorCall(onError, MESSAGE);
			const [error] = onError.mock.calls[0].arguments;
			assert.equal(error.eresult, SteamUser.EResult.Expired);
			assert.equal(client._connecting, false);
			assert.equal(client._readFiles.mock.callCount(), 0);
		});
	}

	it('checks the saved token on relogon (logOn(true))', async () => {
		const client = makeClient({_logOnDetails: {access_token: makeToken(60)}});
		const onError = mock.fn();
		client.on('error', onError);

		SteamUser.prototype.logOn.call(client, true);
		await setImmediate();

		assertErrorCall(onError, MESSAGE);
		assert.equal(client._readFiles.mock.callCount(), 0);
	});

	it('continues logon for a token valid for more than 10 minutes', async () => {
		const client = makeClient();
		const onError = mock.fn();
		client.on('error', onError);

		SteamUser.prototype.logOn.call(client, {refreshToken: makeToken(11 * 60)});
		await setImmediate();

		assert.equal(onError.mock.callCount(), 0);
		assert.equal(client._connecting, true);
		assert.equal(client._readFiles.mock.callCount(), 1);
	});
});
