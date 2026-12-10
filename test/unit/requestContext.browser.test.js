import { jsonResponse, mockFetch } from './helpers.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdir } from 'node:fs/promises';

// The library decides whether it's in a browser as it loads, by whether there's a `window`. So this file gives it one
//   first, for it to run as it would on a page.
globalThis.window = globalThis;
process.env.CLAUDECODE = '1';
const { makeRequest } = await import('../../src/common/apiRequest.js');
const { getAgentName } = await import('../../src/common/requestContext.js');
const { isNode } = await import('../../src/common/node.js');

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

test('a browser only sends a session ID, held in memory', async () => {
	assert.equal(isNode, false);
	const requests = mockFetch(() => jsonResponse({}));
	await makeRequest({ path: '/things' });
	await makeRequest({ method: 'POST', path: '/things', payload: {} });

	const [{ headers }, second] = requests;
	assert.match(headers['X-Redivis-Client-Session-Id'], UUID_V4);
	assert.equal(second.headers['X-Redivis-Client-Session-Id'], headers['X-Redivis-Client-Session-Id']);
	assert.deepEqual(Object.keys(headers).sort(), [
		'Authorization',
		'X-Redivis-Client',
		'X-Redivis-Client-Session-Id',
		'X-Redivis-Client-Version',
	]);

	// No agent is detected, since a browser can't set the User-Agent to report it, and nothing is saved for a device ID
	assert.equal(await getAgentName(), null);
	assert.deepEqual(await readdir(process.env.REDIVIS_CONFIG_DIR), []);
});
