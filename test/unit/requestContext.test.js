import { jsonResponse, mockFetch } from './helpers.js';
import { after, afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import redivis from '../../index.js';
import { makeRequest } from '../../src/common/apiRequest.js';
import { downloadFile } from '../../src/common/download.js';
import { detectAgentName } from '../../src/common/requestContext.js';
import { resolveContent, uploadToTempUpload } from '../../src/common/upload.js';

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SESSION_HEADER = 'X-Redivis-Client-Session-Id';
const DEVICE_HEADER = 'X-Redivis-Device-Id';

const testDir = await mkdtemp(join(tmpdir(), 'redivis-request-context-test-'));
after(() => rm(testDir, { recursive: true, force: true }));

// The config directory of the requests made through the library itself (as opposed to through freshModule(), below)
const configDir = join(testDir, 'library');
process.env.REDIVIS_CONFIG_DIR = configDir;
delete process.env.REDIVIS_DEFAULT_NOTEBOOK;
// The agent is detected once, by the library's first request. The helpers cleared the variables of any that's running
//   the tests.
process.env.CLAUDECODE = '1';

afterEach(() => {
	process.env.REDIVIS_CONFIG_DIR = configDir;
	delete process.env.REDIVIS_SESSION_ID;
	delete process.env.REDIVIS_DEFAULT_NOTEBOOK;
	redivis.config({ configDir: null });
});

// The session, device, and agent are each resolved once per process, so each scenario loads the module anew
let moduleCount = 0;
const freshModule = () => import(`../../src/common/requestContext.js?instance=${moduleCount++}`);
const freshHeaders = async () => (await freshModule()).getRequestContextHeaders();

let dirCount = 0;
const newDir = () => join(testDir, `config-${dirCount++}`);

const isRedivisHeader = (name) => /^(x-redivis-|user-agent$)/i.test(name);

test('every API request carries the session, the device, and the agent', async () => {
	let attempts = 0;
	const requests = mockFetch(({ path }) =>
		path === '/flaky' && ++attempts === 1 ? jsonResponse({}, { status: 503 }) : jsonResponse({ results: [] }),
	);
	await makeRequest({ path: '/things' });
	await makeRequest({ method: 'POST', path: '/flaky', payload: {} });
	await redivis.makeApiRequest({ path: '/ranged', headers: { Range: 'bytes=0-1' } });
	await redivis.user('jane').listDatasets();

	assert.equal(requests.length, 5);
	const [{ headers }] = requests;
	assert.match(headers[SESSION_HEADER], UUID_V4);
	assert.match(headers[DEVICE_HEADER], UUID_V4);
	assert.notEqual(headers[SESSION_HEADER], headers[DEVICE_HEADER]);
	assert.match(headers['User-Agent'], /^redivis-js\/[\w.+-]+ agent\/claude$/);
	// Including the retry of the 503, and requests with headers of their own
	for (const request of requests) {
		assert.equal(request.headers[SESSION_HEADER], headers[SESSION_HEADER]);
		assert.equal(request.headers[DEVICE_HEADER], headers[DEVICE_HEADER]);
		assert.equal(request.headers['User-Agent'], headers['User-Agent']);
	}
	assert.equal(requests[3].headers.Range, 'bytes=0-1');

	// The device ID is saved on its own, for the Python and R clients to share
	assert.equal(await readFile(join(configDir, 'device_id'), 'utf8'), `${headers[DEVICE_HEADER]}\n`);
	assert.deepEqual(await readdir(configDir), ['device_id']);
});

test('downloads carry them on each ranged request', async () => {
	const session = (await captureHeaders())[SESSION_HEADER];
	let attempts = 0;
	const requests = mockFetch(() => {
		if (++attempts > 1) {
			return new Response('world', { status: 206, headers: { 'content-range': 'bytes 5-9/10' } });
		}
		// Fails after sending the first half
		let sent = false;
		const body = new ReadableStream({
			pull(controller) {
				if (sent) {
					controller.error(new TypeError('terminated'));
				} else {
					sent = true;
					controller.enqueue(new TextEncoder().encode('hello'));
				}
			},
		});
		return new Response(body, { headers: { 'content-length': '10' } });
	});
	const filePath = join(testDir, 'downloaded.txt');
	await downloadFile({ uri: '/rawFiles/f1', filePath });

	assert.equal(await readFile(filePath, 'utf8'), 'helloworld');
	assert.deepEqual(
		requests.map(({ headers }) => headers.Range),
		[undefined, 'bytes=5-'],
	);
	for (const { headers } of requests) {
		assert.equal(headers[SESSION_HEADER], session);
		assert.match(headers[DEVICE_HEADER], UUID_V4);
		assert.match(headers['User-Agent'], / agent\/claude$/);
	}
});

test('uploads only send them to the API, not to the upload URLs', async () => {
	const STORAGE = 'https://storage.googleapis.test';
	const requests = mockFetch(({ method, url, path, body }) => {
		if (url.origin === STORAGE) {
			return method === 'POST'
				? new Response(null, { status: 201, headers: { location: `${STORAGE}/session/1?upload_id=x` } })
				: new Response(null, { status: 200 });
		} else if (method === 'HEAD') {
			return new Response(null, { status: 404 });
		} else if (path.endsWith('/tempUploads')) {
			return jsonResponse({ results: [{ id: 'temp-0', url: `${STORAGE}/bucket/temp/0?X-Goog-Signature=x` }] });
		}
		return jsonResponse({ ...body, uri: `/tables/demo.ds.t/uploads/${body.name}`, status: 'completed' });
	});

	await redivis
		.table('demo.ds.t')
		.upload()
		.create(new File(['a,b\n1,2\n'], 'data.csv'));
	// A resumable upload, as for larger files: a request that starts the session, and then one for each chunk
	await uploadToTempUpload(
		{ url: `${STORAGE}/bucket/temp/1?X-Goog-Signature=x`, resumable: true },
		await resolveContent(new Uint8Array(16)),
	);

	const storageRequests = requests.filter(({ url }) => url.origin === STORAGE);
	const apiRequests = requests.filter(({ url }) => url.origin === 'https://redivis.test');
	assert.deepEqual(
		storageRequests.map(({ method, url }) => `${method} ${url.pathname}`),
		['PUT /bucket/temp/0', 'POST /bucket/temp/1', 'PUT /session/1'],
	);
	assert.equal(apiRequests.length, 3);
	assert.equal(storageRequests.length + apiRequests.length, requests.length);

	for (const { headers } of storageRequests) {
		assert.deepEqual(Object.keys(headers).filter(isRedivisHeader), []);
	}
	for (const { headers } of apiRequests) {
		assert.match(headers[SESSION_HEADER], UUID_V4);
		assert.match(headers[DEVICE_HEADER], UUID_V4);
	}
});

test('the session ID is a random UUID, kept for the life of the process', async () => {
	const { getRequestContextHeaders } = await freshModule();
	const session = (await getRequestContextHeaders())[SESSION_HEADER];
	assert.match(session, UUID_V4);
	assert.equal((await getRequestContextHeaders())[SESSION_HEADER], session);
	// Even if the variable is set later on, since the library never writes it, and only reads it once
	process.env.REDIVIS_SESSION_ID = 'A0EEBC99-9C0B-4EF8-BB6D-6BB9BD380A11';
	assert.equal((await getRequestContextHeaders())[SESSION_HEADER], session);

	// Another process (here, another instance of the module) has its own
	delete process.env.REDIVIS_SESSION_ID;
	assert.notEqual((await freshHeaders())[SESSION_HEADER], session);
});

test('REDIVIS_SESSION_ID replaces the session ID, if it is a UUID', async () => {
	process.env.REDIVIS_SESSION_ID = 'A0EEBC99-9C0B-4EF8-BB6D-6BB9BD380A11';
	assert.equal((await freshHeaders())[SESSION_HEADER], 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11');
	assert.equal(process.env.REDIVIS_SESSION_ID, 'A0EEBC99-9C0B-4EF8-BB6D-6BB9BD380A11');

	for (const invalid of [
		'',
		'my-session',
		'a0eebc999c0b4ef8bb6d6bb9bd380a11',
		' a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11',
	]) {
		process.env.REDIVIS_SESSION_ID = invalid;
		const session = (await freshHeaders())[SESSION_HEADER];
		assert.match(session, UUID_V4);
		assert.notEqual(session, 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11');
	}
});

test('UUIDs are generated without crypto.randomUUID, as on a page that is not served securely', async (t) => {
	const { randomUUID } = crypto;
	// It's inherited, so this shadows it, until it's deleted
	assert.equal(Object.hasOwn(crypto, 'randomUUID'), false);
	Object.defineProperty(crypto, 'randomUUID', { value: undefined, configurable: true });
	t.after(() => {
		delete crypto.randomUUID;
		assert.equal(crypto.randomUUID, randomUUID);
	});

	process.env.REDIVIS_CONFIG_DIR = newDir();
	const headers = await freshHeaders();
	assert.match(headers[SESSION_HEADER], UUID_V4);
	assert.match(headers[DEVICE_HEADER], UUID_V4);
	assert.notEqual(headers[SESSION_HEADER], (await freshHeaders())[SESSION_HEADER]);
});

test('the device ID is created in a private file, in a private config directory', async () => {
	const dir = join(newDir(), 'nested');
	process.env.REDIVIS_CONFIG_DIR = dir;
	const device = (await freshHeaders())[DEVICE_HEADER];

	assert.match(device, UUID_V4);
	assert.equal(await readFile(join(dir, 'device_id'), 'utf8'), `${device}\n`);
	// No temporary file is left behind
	assert.deepEqual(await readdir(dir), ['device_id']);
	// Windows has no such permissions
	if (process.platform !== 'win32') {
		assert.equal((await stat(join(dir, 'device_id'))).mode & 0o777, 0o600);
		assert.equal((await stat(dir)).mode & 0o777, 0o700);
	}
});

test('an existing device ID is used as it is, by every process', async () => {
	const dir = newDir();
	await mkdir(dir);
	// As another client may have written it, e.g. on Windows
	await writeFile(join(dir, 'device_id'), 'A0EEBC99-9C0B-4EF8-BB6D-6BB9BD380A11\r\n');
	process.env.REDIVIS_CONFIG_DIR = dir;

	assert.equal((await freshHeaders())[DEVICE_HEADER], 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11');
	assert.equal((await freshHeaders())[DEVICE_HEADER], 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11');
	assert.equal(await readFile(join(dir, 'device_id'), 'utf8'), 'A0EEBC99-9C0B-4EF8-BB6D-6BB9BD380A11\r\n');

	// A process that created the ID shares it with those that start later
	const createdIn = newDir();
	process.env.REDIVIS_CONFIG_DIR = createdIn;
	const created = (await freshHeaders())[DEVICE_HEADER];
	assert.equal((await freshHeaders())[DEVICE_HEADER], created);
});

test('the device ID is read once per process', async () => {
	const dir = newDir();
	process.env.REDIVIS_CONFIG_DIR = dir;
	const { getRequestContextHeaders } = await freshModule();
	const [first, second] = await Promise.all([getRequestContextHeaders(), getRequestContextHeaders()]);
	assert.equal(first[DEVICE_HEADER], second[DEVICE_HEADER]);

	await writeFile(join(dir, 'device_id'), 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11\n');
	assert.equal((await getRequestContextHeaders())[DEVICE_HEADER], first[DEVICE_HEADER]);
});

test('a device ID file that does not hold a UUID is replaced', async () => {
	for (const invalid of ['', 'not-a-uuid\n', 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11\nand more\n', '{"id": 1}']) {
		const dir = newDir();
		await mkdir(dir);
		await writeFile(join(dir, 'device_id'), invalid);
		process.env.REDIVIS_CONFIG_DIR = dir;

		const device = (await freshHeaders())[DEVICE_HEADER];
		assert.match(device, UUID_V4);
		assert.equal(await readFile(join(dir, 'device_id'), 'utf8'), `${device}\n`);
		assert.deepEqual(await readdir(dir), ['device_id']);
	}
});

test('the device ID follows the config directory, however it is set', async () => {
	const dir = newDir();
	redivis.config({ configDir: dir });
	const { getRequestContextHeaders } = await freshModule();
	const device = (await getRequestContextHeaders())[DEVICE_HEADER];
	assert.equal(await readFile(join(dir, 'device_id'), 'utf8'), `${device}\n`);

	// It's the same file whichever API endpoint is used, unlike the credentials
	redivis.config({ apiEndpoint: 'https://localhost:8080/api/v1' });
	try {
		assert.equal((await freshHeaders())[DEVICE_HEADER], device);
		assert.deepEqual(await readdir(dir), ['device_id']);
	} finally {
		redivis.config({ apiEndpoint: null });
	}

	const otherDir = newDir();
	redivis.config({ configDir: otherDir });
	const otherDevice = (await getRequestContextHeaders())[DEVICE_HEADER];
	assert.notEqual(otherDevice, device);
	assert.equal(await readFile(join(otherDir, 'device_id'), 'utf8'), `${otherDevice}\n`);
});

test('no device ID is sent if it can not be saved', async (t) => {
	const warn = t.mock.method(console, 'warn', () => {});
	const error = t.mock.method(console, 'error', () => {});
	// A config directory that can't be created, on any platform, since a file is in its way
	const file = join(testDir, 'a-file');
	await writeFile(file, '');
	process.env.REDIVIS_CONFIG_DIR = join(file, 'config');

	const { getRequestContextHeaders } = await freshModule();
	for (let i = 0; i < 2; i++) {
		const headers = await getRequestContextHeaders();
		assert.match(headers[SESSION_HEADER], UUID_V4);
		assert.equal(DEVICE_HEADER in headers, false);
	}

	// Nor from a directory that isn't writable (which doesn't stop root, nor apply to Windows)
	if (process.platform !== 'win32' && process.getuid() !== 0) {
		const readOnlyDir = newDir();
		await mkdir(readOnlyDir, { mode: 0o500 });
		process.env.REDIVIS_CONFIG_DIR = readOnlyDir;
		assert.equal(DEVICE_HEADER in (await freshHeaders()), false);
		assert.deepEqual(await readdir(readOnlyDir), []);
	}

	// The request is sent all the same
	process.env.REDIVIS_CONFIG_DIR = join(file, 'config');
	const headers = await captureHeaders();
	assert.match(headers[SESSION_HEADER], UUID_V4);
	assert.equal(DEVICE_HEADER in headers, false);

	assert.equal(warn.mock.callCount(), 0);
	assert.equal(error.mock.callCount(), 0);
});

test('no device ID is created, or sent, in a Redivis notebook', async () => {
	const dir = newDir();
	process.env.REDIVIS_CONFIG_DIR = dir;
	process.env.REDIVIS_DEFAULT_NOTEBOOK = 'jane.workflow.notebook';

	const headers = await freshHeaders();
	assert.match(headers[SESSION_HEADER], UUID_V4);
	assert.equal(DEVICE_HEADER in headers, false);
	await assert.rejects(stat(dir), { code: 'ENOENT' });

	// Not even one that already exists, e.g. in a config directory that was copied into the notebook
	await mkdir(dir);
	await writeFile(join(dir, 'device_id'), 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11\n');
	assert.equal(DEVICE_HEADER in (await freshHeaders()), false);
	assert.equal(DEVICE_HEADER in (await captureHeaders()), false);
});

// The agent that's detected in an environment of just these variables
function detect(variables, { devinFile = false } = {}) {
	return detectAgentName(
		(name) => variables[name],
		async (file) => devinFile && file === '/opt/.devin',
	);
}

test('detects each agent by its environment', async () => {
	const cases = [
		[{ AI_AGENT: 'my-agent' }, 'my-agent'],
		[{ AI_AGENT: ' padded\t' }, 'padded'],
		[{ AI_AGENT: 'github-copilot-cli' }, 'github-copilot'],
		[{ AI_AGENT: ' github-copilot-cli ' }, 'github-copilot'],
		[{ AGENT: 'goose' }, 'goose'],
		[{ AGENT: ' amp ' }, 'amp'],
		[{ CURSOR_TRACE_ID: 'abc' }, 'cursor'],
		[{ CURSOR_AGENT: '1' }, 'cursor-cli'],
		[{ CURSOR_EXTENSION_HOST_ROLE: 'agent-exec' }, 'cursor-cli'],
		[{ CURSOR_EXTENSION_HOST_ROLE: 'user' }, null],
		[{ GEMINI_CLI: '1' }, 'gemini'],
		[{ CODEX_SANDBOX: 'seatbelt' }, 'codex'],
		[{ CODEX_CI: '1' }, 'codex'],
		[{ CODEX_THREAD_ID: 'abc' }, 'codex'],
		[{ ANTIGRAVITY_AGENT: '1' }, 'antigravity'],
		[{ AUGMENT_AGENT: '1' }, 'augment-cli'],
		[{ OPENCODE: '1' }, 'opencode'],
		[{ OPENCODE: 'true' }, null],
		[{ OPENCODE_CLIENT: 'cli' }, 'opencode'],
		[{ CLAUDECODE: '1' }, 'claude'],
		[{ CLAUDE_CODE: '1' }, 'claude'],
		[{ CLAUDECODE: '1', CLAUDE_CODE_IS_COWORK: '1' }, 'cowork'],
		[{ CLAUDE_CODE: '1', CLAUDE_CODE_IS_COWORK: '1' }, 'cowork'],
		[{ CLAUDE_CODE_IS_COWORK: '1' }, null],
		[{ REPL_ID: 'abc' }, 'replit'],
		[{ COPILOT_MODEL: 'gpt' }, 'github-copilot'],
		[{ COPILOT_ALLOW_ALL: 'true' }, 'github-copilot'],
		[{ COPILOT_GITHUB_TOKEN: 'token' }, 'github-copilot'],
		[{}, null],
		// A variable that's set, but empty, is as good as unset
		[{ AI_AGENT: '', AGENT: '  ', CURSOR_TRACE_ID: '', CLAUDECODE: '', REPL_ID: '' }, null],
	];
	for (const [variables, expected] of cases) {
		assert.equal(await detect(variables), expected, JSON.stringify(variables));
	}

	assert.equal(await detect({}, { devinFile: true }), 'devin');
	assert.equal(await detect({ REPL_ID: 'abc' }, { devinFile: true }), 'replit');
});

test('the first agent to match wins, in the order of the table', async () => {
	// Each rule's variable, in order, and the agent it names
	const rules = [
		['AI_AGENT', 'first', 'first'],
		['AGENT', 'second', 'second'],
		['CURSOR_TRACE_ID', '1', 'cursor'],
		['CURSOR_AGENT', '1', 'cursor-cli'],
		['GEMINI_CLI', '1', 'gemini'],
		['CODEX_SANDBOX', '1', 'codex'],
		['ANTIGRAVITY_AGENT', '1', 'antigravity'],
		['AUGMENT_AGENT', '1', 'augment-cli'],
		['OPENCODE', '1', 'opencode'],
		['CLAUDECODE', '1', 'claude'],
		['REPL_ID', '1', 'replit'],
		['COPILOT_MODEL', '1', 'github-copilot'],
	];
	for (let i = 0; i < rules.length; i++) {
		const variables = Object.fromEntries(rules.slice(i).map(([name, value]) => [name, value]));
		assert.equal(await detect(variables, { devinFile: true }), rules[i][2]);
	}
});

test('agent names are sanitized as the server does', async () => {
	assert.equal(await detect({ AI_AGENT: 'My Agent/2.0 (beta); x' }), 'myagent2.0betax');
	assert.equal(await detect({ AGENT: 'Scope@Name_v1.2-RC' }), 'scope@name_v1.2-rc');
	assert.equal(await detect({ AI_AGENT: 'a'.repeat(100) }), 'a'.repeat(64));
	// Cut after the other characters are dropped
	assert.equal(await detect({ AI_AGENT: `${'a b'.repeat(40)}` }), 'ab'.repeat(32));
	// A name with nothing left is no agent at all, rather than falling through to the next rule
	assert.equal(await detect({ AI_AGENT: '(/)', CLAUDECODE: '1' }), null);
	assert.equal(await detect({ AGENT: '日本語', CLAUDECODE: '1' }), null);
});

test('the agent is detected from the environment once', async () => {
	const { getAgentName } = await freshModule();
	assert.equal(await getAgentName(), 'claude');
	process.env.CLAUDECODE = '';
	process.env.GEMINI_CLI = '1';
	try {
		assert.equal(await getAgentName(), 'claude');
		assert.equal(await (await freshModule()).getAgentName(), 'gemini');
		// The library itself detected its agent with its first request
		assert.match((await captureHeaders())['User-Agent'], /^redivis-js\/[\w.+-]+ agent\/claude$/);
	} finally {
		process.env.CLAUDECODE = '1';
		delete process.env.GEMINI_CLI;
	}
});

// The headers of an API request made by the library
async function captureHeaders() {
	const requests = mockFetch(() => jsonResponse({}));
	await makeRequest({ path: '/things' });
	return requests[0].headers;
}

// Last, since a proxy can't be unset
test('requests through an API proxy carry neither ID, and create no device ID', async () => {
	const proxyConfigDir = newDir();
	redivis.config({ configDir: proxyConfigDir });
	const requests = mockFetch(() => jsonResponse({ results: [] }));

	redivis.setApiProxy('https://proxy.test/redivis');
	await makeRequest({ path: '/things' });
	await redivis.user('jane').listDatasets();

	assert.equal(requests.length, 2);
	for (const { url, headers } of requests) {
		assert.equal(url.origin, 'https://proxy.test');
		assert.equal(headers[SESSION_HEADER], undefined);
		assert.equal(headers[DEVICE_HEADER], undefined);
		// The proxy is still told which client, and agent, is calling it, as it was before
		assert.equal(headers['X-Redivis-Client'], 'redivis-js');
		assert.match(headers['User-Agent'], /^redivis-js\/[\w.+-]+ agent\/claude$/);
	}
	await assert.rejects(stat(proxyConfigDir), { code: 'ENOENT' });
});
