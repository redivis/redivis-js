import { getConfigDir } from './config.js';
import { getEnv, importNodeModule, isNode } from './node.js';

// What the client reports about itself with every API request, so that Redivis can record which client made a job or
//   an upload: an ID for this session, an ID for this install, and the agent harness it's running under, if any. The
//   Python and R clients send the same, and share the install's ID, so keep the three in step. The two IDs only ever
//   go to the Redivis API (see makeRequest()), never to another host, such as the signed URLs that files are uploaded
//   to, or a proxy set with setApiProxy().

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SESSION_ID_HEADER = 'X-Redivis-Client-Session-Id';
const DEVICE_ID_HEADER = 'X-Redivis-Device-Id';
const DEVICE_ID_FILE_NAME = 'device_id';
const MAX_AGENT_NAME_LENGTH = 64;

// The agent harness that this process is running under, by the environment that each one sets. The first rule to match
//   wins. Rows 1 and 3-13 are those of @vercel/detect-agent (https://www.npmjs.com/package/@vercel/detect-agent), as of
//   2026-12-08; row 2 is the second standard variable that huggingface_hub honours. "Non-empty" is as is, other than
//   for rows 1 and 2, which are trimmed first.
const AGENT_RULES = [
	/*  1 */ (env) => (env('AI_AGENT')?.trim() === 'github-copilot-cli' ? 'github-copilot' : env('AI_AGENT')?.trim()),
	/*  2 */ (env) => env('AGENT')?.trim(),
	/*  3 */ (env) => env('CURSOR_TRACE_ID') && 'cursor',
	/*  4 */ (env) => (env('CURSOR_AGENT') || env('CURSOR_EXTENSION_HOST_ROLE') === 'agent-exec') && 'cursor-cli',
	/*  5 */ (env) => env('GEMINI_CLI') && 'gemini',
	/*  6 */ (env) => (env('CODEX_SANDBOX') || env('CODEX_CI') || env('CODEX_THREAD_ID')) && 'codex',
	/*  7 */ (env) => env('ANTIGRAVITY_AGENT') && 'antigravity',
	/*  8 */ (env) => env('AUGMENT_AGENT') && 'augment-cli',
	/*  9 */ (env) => (env('OPENCODE') === '1' || env('OPENCODE_CLIENT')) && 'opencode',
	/* 10 */ (env) => (env('CLAUDECODE') || env('CLAUDE_CODE')) && (env('CLAUDE_CODE_IS_COWORK') ? 'cowork' : 'claude'),
	/* 11 */ (env) => env('REPL_ID') && 'replit',
	/* 12 */ (env) =>
		(env('COPILOT_MODEL') || env('COPILOT_ALLOW_ALL') || env('COPILOT_GITHUB_TOKEN')) && 'github-copilot',
	/* 13 */ async (env, fileExists) => (await fileExists('/opt/.devin')) && 'devin',
];

// undefined until the first request
let clientSessionId;
let agentNamePromise;
// The device ID of each config directory that's been used (which changes when config({configDir}) does), or null for
//   one where it couldn't be saved
const deviceIdPromises = new Map();

/**
 * The headers that identify this session, and this install, to the Redivis API.
 *
 * - `X-Redivis-Client-Session-Id`: a random UUID for this process (or page, in the browser), or the REDIVIS_SESSION_ID
 *   environment variable, if it's a UUID, so that an orchestrator can share one ID with the processes it starts.
 * - `X-Redivis-Device-Id`: a random UUID for this install, kept in the `device_id` file of the config directory, which
 *   the Python and R clients share. It's only sent once it's been saved, and never from a browser, nor from a Redivis
 *   notebook.
 *
 * @returns {Promise<Record<string, string>>}
 */
export async function getRequestContextHeaders() {
	const headers = { [SESSION_ID_HEADER]: getClientSessionId() };
	const deviceId = await getDeviceId();
	if (deviceId) {
		headers[DEVICE_ID_HEADER] = deviceId;
	}
	return headers;
}

/**
 * The name of the agent harness that this process is running under (e.g. `claude`), which is appended to the
 * User-Agent as `agent/<name>`, or null if there isn't one. It's detected once, and only in Node, since a browser
 * can't set the User-Agent.
 *
 * @returns {Promise<string | null>}
 */
export async function getAgentName() {
	if (!isNode) {
		return null;
	}
	agentNamePromise ??= detectAgentName().catch(() => null);
	return agentNamePromise;
}

/**
 * The agent harness that an environment is one of, by AGENT_RULES. The arguments stand in for the process's own
 * environment, and filesystem.
 *
 * @param {(name: string) => string | undefined} [env] Reads an environment variable
 * @param {(file: string) => Promise<boolean>} [fileExists]
 * @returns {Promise<string | null>}
 */
export async function detectAgentName(env = getEnv, fileExists = nodeFileExists) {
	for (const rule of AGENT_RULES) {
		const agentName = await rule(env, fileExists);
		if (agentName) {
			return sanitizeAgentName(agentName);
		}
	}
	return null;
}

// As the server does, since the name ends up in its logs: lowercase letters, digits, and @._- only. Null if that
//   leaves nothing.
function sanitizeAgentName(agentName) {
	return (
		agentName
			.toLowerCase()
			.replace(/[^a-z0-9@._-]/g, '')
			.slice(0, MAX_AGENT_NAME_LENGTH) || null
	);
}

async function nodeFileExists(file) {
	const { access } = await importNodeModule('fs/promises');
	return access(file).then(
		() => true,
		() => false,
	);
}

function getClientSessionId() {
	if (!clientSessionId) {
		const sharedSessionId = getEnv('REDIVIS_SESSION_ID');
		clientSessionId = (sharedSessionId && isUuid(sharedSessionId) ? sharedSessionId : generateUuid()).toLowerCase();
	}
	return clientSessionId;
}

async function getDeviceId() {
	if (!isNode || getEnv('REDIVIS_DEFAULT_NOTEBOOK')) {
		return null;
	}
	try {
		const configDir = await getConfigDir();
		if (!deviceIdPromises.has(configDir)) {
			// An ID that couldn't be saved is never sent, since it would be a different one each time
			deviceIdPromises.set(
				configDir,
				loadDeviceId(configDir).catch(() => null),
			);
		}
		return await deviceIdPromises.get(configDir);
	} catch {
		// e.g. there's no home directory. A request never fails, nor warns, for want of a device ID.
		return null;
	}
}

// Reads the config directory's device ID, creating it if there isn't a valid one
async function loadDeviceId(configDir) {
	const { link, mkdir, open, readFile, rename, rm } = await importNodeModule('fs/promises');
	const path = await importNodeModule('path');
	const deviceIdFile = path.join(configDir, DEVICE_ID_FILE_NAME);

	// The file holds the UUID and a trailing newline, and nothing else
	const readDeviceId = async () => {
		try {
			const savedDeviceId = (await readFile(deviceIdFile, 'utf8')).trim();
			return isUuid(savedDeviceId) ? savedDeviceId.toLowerCase() : null;
		} catch {
			return null;
		}
	};

	const savedDeviceId = await readDeviceId();
	if (savedDeviceId) {
		return savedDeviceId;
	}

	const deviceId = generateUuid().toLowerCase();
	await mkdir(configDir, { recursive: true, mode: 0o700 });
	// Write a temporary file and swap it into place, so that another process never reads a partially written file
	const tempPath = path.join(configDir, `.${DEVICE_ID_FILE_NAME}.${generateUuid()}`);
	const handle = await open(tempPath, 'wx', 0o600);
	try {
		await handle.writeFile(`${deviceId}\n`);
		await handle.close();
		try {
			// Unlike renaming it, linking the file fails if another process (of any of the clients) has created the
			//   file since we looked, in which case that process's ID is the one to use
			await link(tempPath, deviceIdFile);
		} catch {
			// Either the file now exists, or the filesystem has no hard links
			const concurrentDeviceId = await readDeviceId();
			if (concurrentDeviceId) {
				return concurrentDeviceId;
			}
			await rename(tempPath, deviceIdFile);
		}
		return deviceId;
	} catch (e) {
		// e.g. on Windows, where a file that another process has open can't be replaced
		const concurrentDeviceId = await readDeviceId();
		if (concurrentDeviceId) {
			return concurrentDeviceId;
		}
		throw e;
	} finally {
		await handle.close().catch(() => {});
		await rm(tempPath, { force: true }).catch(() => {});
	}
}

function isUuid(value) {
	return UUID_REGEX.test(value);
}

// A random (version 4) UUID
function generateUuid() {
	if (typeof crypto.randomUUID === 'function') {
		return crypto.randomUUID();
	}
	// Browsers only provide randomUUID() to pages served securely (over https, or from localhost), unlike
	//   getRandomValues()
	const bytes = crypto.getRandomValues(new Uint8Array(16));
	bytes[6] = (bytes[6] & 0x0f) | 0x40;
	bytes[8] = (bytes[8] & 0x3f) | 0x80;
	const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
