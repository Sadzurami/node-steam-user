// Tests for the persona updates patch (patch 1) on this fork. See docs/agents.md.

const assert = require('node:assert/strict');
const {describe, it, mock} = require('node:test');
const {setImmediate} = require('node:timers/promises');

const SteamUser = require('../index.js');
const EMsg = require('../enums/EMsg.js');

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
