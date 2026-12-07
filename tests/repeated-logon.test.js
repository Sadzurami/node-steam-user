// Tests for the repeated logon patch (patch 2) on this fork. See docs/agents.md.

const assert = require('node:assert/strict');
const {EventEmitter} = require('node:events');
const {describe, it, mock} = require('node:test');
const {setImmediate} = require('node:timers/promises');

const SteamUser = require('../index.js');
const {assertErrorCall} = require('./helpers.js');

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
