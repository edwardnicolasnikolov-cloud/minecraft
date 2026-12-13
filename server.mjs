#!/usr/bin/env node
// mc-wasm desktop backend (Node 18+, no dependencies). The iOS app implements the same routes in Swift.
//   static launcher           /                    (HTTP Range support: CheerpJ reads /app/ files in ranges)
//   game files (managed)      /user/<path>         read-only, from ./instance/minecraft
//   launcher                  /launcher/{manifest,installed,install,progress,account}
//   Microsoft sign-in         /auth/{status,config,device/start,device/poll,refresh,signout}
// Binds to 127.0.0.1 only. Tokens are stored in ./instance/account.json (mode 600) on this machine.
//
// MS_CLIENT_ID=<Azure app id> sets the sign-in app; it can also be set in the launcher's Settings.
// The Azure app must be approved by Mojang for the Minecraft API (https://aka.ms/mce-reviewappid).

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { ENDPOINTS, installVersion, listInstalled } from './lib/installer.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const INSTANCE = path.resolve(process.env.MCWASM_INSTANCE || path.join(ROOT, 'instance'));
const GAME_ROOT = path.join(INSTANCE, 'minecraft');
const EAGLER_DIR = path.join(INSTANCE, 'eaglercraft'); // the user's own EaglercraftX build, never bundled
const PORT = Number(process.env.PORT || 8080);
fs.mkdirSync(GAME_ROOT, { recursive: true });
fs.mkdirSync(EAGLER_DIR, { recursive: true });

const MIME = {
	'.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
	'.css': 'text/css; charset=utf-8', '.json': 'application/json', '.wasm': 'application/wasm', '.so': 'application/octet-stream',
	'.jar': 'application/java-archive', '.svg': 'image/svg+xml', '.png': 'image/png', '.md': 'text/plain; charset=utf-8'
};

// ---------- small persistent stores ----------
function readJson(file, fallback) {
	try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
function writeJson(file, obj, mode = 0o600) {
	fs.writeFileSync(file, JSON.stringify(obj, null, 2), { mode });
}
const CONFIG_FILE = path.join(INSTANCE, 'config.json');
const ACCOUNT_FILE = path.join(INSTANCE, 'account.json');
const MANIFEST_FILE = path.join(INSTANCE, 'manifest.json');
const clientId = () => (process.env.MS_CLIENT_ID || readJson(CONFIG_FILE, {}).clientId || '').trim();

function publicAccount() {
	const a = readJson(ACCOUNT_FILE, null);
	if (!a) return { signedIn: false };
	return { signedIn: true, name: a.name, uuid: a.uuid, ownsJava: a.ownsJava, accessToken: a.accessToken, expiresAt: a.expiresAt };
}

// ---------- HTTP helpers ----------
function sendJson(res, code, obj) {
	res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' });
	res.end(JSON.stringify(obj));
}
async function readBody(req) {
	let body = '';
	for await (const chunk of req) body += chunk;
	try { return JSON.parse(body || '{}'); } catch { return {}; }
}

function serveFrom(base, rel, req, res) {
	const file = path.normalize(path.join(base, rel));
	if (!file.startsWith(base + path.sep) && file !== base) return sendJson(res, 403, { error: 'forbidden' });
	let target = file;
	if (fs.existsSync(target) && fs.statSync(target).isDirectory()) target = path.join(target, 'index.html');
	if (!fs.existsSync(target)) { res.writeHead(404); return res.end('not found'); }
	const size = fs.statSync(target).size;
	const headers = { 'content-type': MIME[path.extname(target)] || 'application/octet-stream', 'accept-ranges': 'bytes', 'cache-control': 'no-cache' };
	const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
	if (range) {
		const start = range[1] === '' ? Math.max(0, size - Number(range[2])) : Number(range[1]);
		const end = Math.min(range[1] !== '' && range[2] !== '' ? Number(range[2]) : size - 1, size - 1);
		if (start > end) { res.writeHead(416, { 'content-range': `bytes */${size}` }); return res.end(); }
		res.writeHead(206, { ...headers, 'content-range': `bytes ${start}-${end}/${size}`, 'content-length': end - start + 1 });
		if (req.method === 'HEAD') return res.end();
		return fs.createReadStream(target, { start, end }).pipe(res);
	}
	res.writeHead(200, { ...headers, 'content-length': size });
	if (req.method === 'HEAD') return res.end();
	fs.createReadStream(target).pipe(res);
}

// ---------- Microsoft / Xbox Live / Minecraft services ----------
const pendingLogins = new Map(); // sid -> { deviceCode, expires }

async function postForm(url, form) {
	const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(form) });
	return { status: r.status, body: await r.json().catch(() => ({})) };
}
async function postJson(url, body) {
	const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify(body) });
	return { status: r.status, body: await r.json().catch(() => ({})) };
}

async function minecraftLogin(msAccessToken) {
	const xbl = await postJson('https://user.auth.xboxlive.com/user/authenticate', {
		Properties: { AuthMethod: 'RPS', SiteName: 'user.auth.xboxlive.com', RpsTicket: `d=${msAccessToken}` },
		RelyingParty: 'http://auth.xboxlive.com', TokenType: 'JWT'
	});
	if (xbl.status !== 200) throw new Error(`Xbox Live sign-in failed (${xbl.status})`);
	const uhs = xbl.body.DisplayClaims.xui[0].uhs;
	const xsts = await postJson('https://xsts.auth.xboxlive.com/xsts/authorize', {
		Properties: { SandboxId: 'RETAIL', UserTokens: [xbl.body.Token] }, RelyingParty: 'rp://api.minecraftservices.com/', TokenType: 'JWT'
	});
	if (xsts.status !== 200) {
		const hints = { 2148916233: 'This Microsoft account has no Xbox profile yet: sign in once at xbox.com.', 2148916238: 'Child account: an adult must add it to a Microsoft family.' };
		throw new Error(hints[xsts.body.XErr] || `XSTS failed (${xsts.status}, XErr ${xsts.body.XErr ?? '?'})`);
	}
	const mc = await postJson('https://api.minecraftservices.com/authentication/login_with_xbox', { identityToken: `XBL3.0 x=${uhs};${xsts.body.Token}` });
	if (mc.status === 403) throw new Error('Minecraft services refused this Azure app (403). It must be approved by Mojang first: https://aka.ms/mce-reviewappid');
	if (mc.status !== 200) throw new Error(`Minecraft login failed (${mc.status})`);
	const auth = { Authorization: `Bearer ${mc.body.access_token}` };
	const ent = await (await fetch('https://api.minecraftservices.com/entitlements/mcstore', { headers: auth })).json().catch(() => ({}));
	const ownsJava = (ent.items || []).some((i) => i.name === 'game_minecraft' || i.name === 'product_minecraft');
	const prof = await fetch('https://api.minecraftservices.com/minecraft/profile', { headers: auth });
	const p = prof.status === 200 ? await prof.json() : null;
	return {
		ownsJava,
		name: p?.name || null,
		uuid: p ? p.id.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5') : null,
		accessToken: mc.body.access_token,
		expiresAt: Date.now() + (mc.body.expires_in || 86400) * 1000
	};
}

async function finishLogin(msTokens) {
	const acct = await minecraftLogin(msTokens.access_token);
	writeJson(ACCOUNT_FILE, { ...acct, refreshToken: msTokens.refresh_token || readJson(ACCOUNT_FILE, {}).refreshToken || null });
	return publicAccount();
}

async function handleAuth(req, res, route) {
	if (route === '/auth/status') return sendJson(res, 200, { available: Boolean(clientId()), clientIdSet: Boolean(clientId()) });
	if (route === '/auth/config' && req.method === 'POST') {
		const { clientId: id } = await readBody(req);
		if (id && !/^[0-9a-f-]{36}$/i.test(id.trim())) return sendJson(res, 200, { error: 'That does not look like an Azure Application (client) ID (a GUID).' });
		writeJson(CONFIG_FILE, { ...readJson(CONFIG_FILE, {}), clientId: (id || '').trim() });
		return sendJson(res, 200, { ok: true, available: Boolean(clientId()) });
	}
	if (route === '/auth/signout' && req.method === 'POST') {
		fs.rmSync(ACCOUNT_FILE, { force: true });
		return sendJson(res, 200, { ok: true });
	}
	if (!clientId()) return sendJson(res, 200, { error: 'Sign-in needs an Azure app ID: add it in Settings.' });
	try {
		if (route === '/auth/device/start' && req.method === 'POST') {
			const r = await postForm('https://login.microsoftonline.com/consumers/oauth2/v2.0/devicecode', { client_id: clientId(), scope: 'XboxLive.signin offline_access' });
			if (r.status !== 200) return sendJson(res, 200, { error: r.body.error_description || 'device code request failed' });
			const sid = crypto.randomUUID();
			pendingLogins.set(sid, { deviceCode: r.body.device_code, expires: Date.now() + r.body.expires_in * 1000 });
			return sendJson(res, 200, { sid, user_code: r.body.user_code, verification_uri: r.body.verification_uri, message: r.body.message, interval: r.body.interval });
		}
		if (route === '/auth/device/poll' && req.method === 'POST') {
			const { sid } = await readBody(req);
			const s = pendingLogins.get(sid);
			if (!s || Date.now() > s.expires) return sendJson(res, 200, { error: 'Sign-in expired, start again' });
			const t = await postForm('https://login.microsoftonline.com/consumers/oauth2/v2.0/token', {
				grant_type: 'urn:ietf:params:oauth:grant-type:device_code', client_id: clientId(), device_code: s.deviceCode
			});
			if (t.body.error === 'authorization_pending') return sendJson(res, 200, { pending: true });
			if (t.body.error === 'slow_down') return sendJson(res, 200, { pending: true, slowDown: true });
			pendingLogins.delete(sid);
			if (t.body.error) return sendJson(res, 200, { error: t.body.error_description || t.body.error });
			return sendJson(res, 200, await finishLogin(t.body));
		}
		if (route === '/auth/refresh' && req.method === 'POST') {
			const a = readJson(ACCOUNT_FILE, null);
			if (!a?.refreshToken) return sendJson(res, 200, { error: 'Not signed in' });
			const t = await postForm('https://login.microsoftonline.com/consumers/oauth2/v2.0/token', {
				grant_type: 'refresh_token', client_id: clientId(), refresh_token: a.refreshToken, scope: 'XboxLive.signin offline_access'
			});
			if (t.body.error) return sendJson(res, 200, { error: t.body.error_description || t.body.error });
			return sendJson(res, 200, await finishLogin(t.body));
		}
	} catch (e) {
		return sendJson(res, 200, { error: e.message });
	}
	sendJson(res, 404, { error: 'unknown auth route' });
}

// ---------- EaglercraftX (bring your own build) ----------
const EAGLER_FILE = path.join(EAGLER_DIR, 'client.html');
function eaglerStatus() {
	try {
		const st = fs.statSync(EAGLER_FILE);
		return { installed: true, size: st.size, importedAt: st.mtimeMs, name: readJson(path.join(EAGLER_DIR, 'meta.json'), {}).name || 'client.html' };
	} catch {
		return { installed: false };
	}
}
async function handleEagler(req, res, route) {
	if (route === '/eagler/status') return sendJson(res, 200, eaglerStatus());
	if (route === '/eagler/remove' && req.method === 'POST') {
		fs.rmSync(EAGLER_FILE, { force: true });
		return sendJson(res, 200, eaglerStatus());
	}
	if (route === '/eagler/import' && req.method === 'POST') {
		const tmp = `${EAGLER_FILE}.part`;
		const out = fs.createWriteStream(tmp);
		let size = 0, head = '';
		try {
			for await (const chunk of req) {
				size += chunk.length;
				if (size > 400 * 1024 * 1024) throw new Error('File is larger than 400 MB');
				if (head.length < 4096) head += chunk.toString('utf8', 0, Math.min(chunk.length, 4096));
				if (!out.write(chunk)) await new Promise((r) => out.once('drain', r));
			}
			await new Promise((r, j) => out.end((e) => (e ? j(e) : r())));
			if (!/<html|<!doctype html/i.test(head)) throw new Error('That is not an HTML file. Import the single-file offline build (EaglercraftX_1.8_Offline_*.html).');
			fs.renameSync(tmp, EAGLER_FILE);
			writeJson(path.join(EAGLER_DIR, 'meta.json'), { name: decodeURIComponent(req.headers['x-file-name'] || 'client.html') }, 0o644);
			return sendJson(res, 200, eaglerStatus());
		} catch (e) {
			out.destroy();
			fs.rmSync(tmp, { force: true });
			return sendJson(res, 400, { error: e.message });
		}
	}
	if (route.startsWith('/eagler/')) return serveFrom(EAGLER_DIR, route.slice('/eagler/'.length), req, res);
}

// ---------- launcher ----------
let job = { state: 'idle' };

async function getManifest() {
	const cached = readJson(MANIFEST_FILE, null);
	if (cached && Date.now() - cached.fetchedAt < 3600_000) return cached.manifest;
	try {
		const r = await fetch(ENDPOINTS.manifest);
		if (!r.ok) throw new Error(`HTTP ${r.status}`);
		const manifest = await r.json();
		writeJson(MANIFEST_FILE, { fetchedAt: Date.now(), manifest }, 0o644);
		return manifest;
	} catch (e) {
		if (cached) return cached.manifest; // offline: last known list
		throw e;
	}
}

async function handleLauncher(req, res, route) {
	if (route === '/launcher/account') return sendJson(res, 200, publicAccount());
	if (route === '/launcher/installed' || route === '/user-list/versions') return sendJson(res, 200, { versions: listInstalled(GAME_ROOT), root: 'managed' });
	if (route === '/launcher/progress') return sendJson(res, 200, job);
	if (route === '/launcher/manifest') {
		try { return sendJson(res, 200, await getManifest()); } catch (e) { return sendJson(res, 502, { error: `Could not reach Mojang: ${e.message}` }); }
	}
	if (route === '/launcher/install' && req.method === 'POST') {
		const { id, skipSounds = true } = await readBody(req);
		if (!publicAccount().ownsJava) return sendJson(res, 403, { error: 'Sign in with a Microsoft account that owns Minecraft: Java Edition to download the game.' });
		if (job.state === 'running') return sendJson(res, 409, { error: `Already installing ${job.id}` });
		let entry;
		try { entry = (await getManifest()).versions.find((v) => v.id === id); } catch (e) { return sendJson(res, 502, { error: e.message }); }
		if (!entry) return sendJson(res, 404, { error: `Unknown version ${id}` });
		job = { state: 'running', id, phase: 'starting', done: 0, total: 0 };
		installVersion(entry, GAME_ROOT, { skipSounds, progress: (s) => { job = { ...job, ...s, state: 'running' }; } })
			.then(() => { job = { ...job, state: 'done', phase: 'done' }; })
			.catch((e) => { job = { ...job, state: 'error', error: e.message }; });
		return sendJson(res, 200, { ok: true });
	}
	sendJson(res, 404, { error: 'unknown launcher route' });
}

http
	.createServer(async (req, res) => {
		const route = decodeURIComponent(new URL(req.url, 'http://x').pathname);
		try {
			if (route.startsWith('/auth/')) return await handleAuth(req, res, route);
			if (route.startsWith('/launcher/') || route === '/user-list/versions') return await handleLauncher(req, res, route);
			if (route.startsWith('/eagler/')) return await handleEagler(req, res, route);
			if (route === '/user-list/status') return sendJson(res, 200, { name: 'app storage', native: false });
			if (route.startsWith('/user/')) return serveFrom(GAME_ROOT, route.slice('/user/'.length), req, res);
			if (route.startsWith('/instance/')) return sendJson(res, 403, { error: 'forbidden' }); // never serve tokens
			return serveFrom(ROOT, route.slice(1), req, res);
		} catch (e) {
			sendJson(res, 500, { error: String(e?.message || e) });
		}
	})
	.listen(PORT, '127.0.0.1', () => {
		console.log(`mc-wasm launcher on http://localhost:${PORT}  (game files: ${GAME_ROOT})`);
	});
