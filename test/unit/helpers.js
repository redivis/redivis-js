import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Shared setup for the offline tests, which run against a mocked fetch. Import this before the library.
process.env.REDIVIS_API_ENDPOINT = 'https://redivis.test/api/v1';
// A provided token means requests never trigger an interactive login, nor read cached credentials
process.env.REDIVIS_API_TOKEN = 'test-token';

// A config directory of its own, so that the tests never read or write the real one (e.g. its device ID)
const configDir = mkdtempSync(join(tmpdir(), 'redivis-js-test-config-'));
process.env.REDIVIS_CONFIG_DIR = configDir;
process.on('exit', () => rmSync(configDir, { recursive: true, force: true }));

// The variables that agent harnesses set, which the library looks for (see requestContext.js). The tests may themselves
//   be run by an agent, so they start without any.
export const AGENT_VARIABLES = [
	'AI_AGENT',
	'AGENT',
	'CURSOR_TRACE_ID',
	'CURSOR_AGENT',
	'CURSOR_EXTENSION_HOST_ROLE',
	'GEMINI_CLI',
	'CODEX_SANDBOX',
	'CODEX_CI',
	'CODEX_THREAD_ID',
	'ANTIGRAVITY_AGENT',
	'AUGMENT_AGENT',
	'OPENCODE',
	'OPENCODE_CLIENT',
	'CLAUDECODE',
	'CLAUDE_CODE',
	'CLAUDE_CODE_IS_COWORK',
	'REPL_ID',
	'COPILOT_MODEL',
	'COPILOT_ALLOW_ALL',
	'COPILOT_GITHUB_TOKEN',
];
for (const variable of AGENT_VARIABLES) delete process.env[variable];
// Likewise, so that each test process has a session of its own
delete process.env.REDIVIS_SESSION_ID;

export const API_ROOT = 'https://redivis.test/api/v1';

// Replaces fetch with `handler({ url, path, method, headers, body })`, which returns a Response (or throws, to simulate
//   a network failure). Returns the list of requests made.
export function mockFetch(handler) {
	const requests = [];
	globalThis.fetch = async (url, init = {}) => {
		url = new URL(url);
		const request = {
			url,
			path: url.pathname.replace('/api/v1', ''),
			method: init.method || 'GET',
			headers: init.headers || {},
			signal: init.signal,
			body: typeof init.body === 'string' ? JSON.parse(init.body) : init.body,
			rawBody: init.body,
		};
		requests.push(request);
		return handler(request);
	};
	return requests;
}

export function jsonResponse(body, { status = 200, headers = {} } = {}) {
	return new Response(JSON.stringify(body), {
		status,
		headers: { 'content-type': 'application/json', ...headers },
	});
}

// Serializes arrow record batches as an IPC stream body. A `sentinel` adds the empty batch that ends a read stream.
export async function arrowResponse(batches, { sentinel = false, status = 200, headers = {} } = {}) {
	const { RecordBatchStreamWriter } = await import('apache-arrow');
	const writer = new RecordBatchStreamWriter();
	for (const batch of batches) writer.write(batch);
	if (sentinel) writer.write(batches[0].slice(0, 0));
	writer.finish();
	return new Response(writer.toUint8Array(true), {
		status,
		headers: { 'content-type': 'application/vnd.apache.arrow.stream', ...headers },
	});
}
