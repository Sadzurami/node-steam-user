// Shared helpers for the tests of this fork's local patches. See docs/agents.md.

const assert = require('node:assert/strict');

exports.assertErrorCall = (fn, message) => {
	assert.equal(fn.mock.callCount(), 1);
	assert.equal(fn.mock.calls[0].arguments.length, 1);
	const [error] = fn.mock.calls[0].arguments;
	assert.ok(error instanceof Error);
	assert.equal(error.message, message);
};
