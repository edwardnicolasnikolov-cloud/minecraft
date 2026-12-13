#!/usr/bin/env node
// Local dev server for mc-wasm. No dependencies (Node 18+).
//  - Serves this folder with HTTP Range support (CheerpJ reads /app/ files in byte ranges).
//  - Optional: Microsoft -> Xbox Live -> Minecraft sign-in at /auth/*, because those endpoints
//    have no CORS headers and cannot be called from a page. Runs only on 127.0.0.1.
//
// Usage:  node server.mjs                       (offline mode only)
//         MS_CLIENT_ID=<azure app id> node server.mjs   (enables sign-in)
// The Azure app must be a public client with personal accounts enabled AND approved by
// Mojang for the Minecraft API (https://aka.ms/mce-reviewappid), or login_with_xbox returns 403.

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 8080);
const CLIENT_ID = process.env.MS_CLIENT_ID || '';

const MIME = {
	'.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
	'.css': 'text/css; charset=utf-8', '.json': 'application/json', '.wasm': 'application/wasm', '.so': 'application/octet-stream',
	'.jar': 'application/java-archive', '.svg': 'image/svg+xml', '.png': 'image/png', '.md': 'text/plain; charset=utf-8'
};

function sendJson(res, code, obj) {
	res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' });
	res.end(JSON.stringify(obj));
}

function serveStatic(req, res) {
	const urlPath = decodeURIComponent(new URL(req.url, 'http://x').pathname);
	let file = path.normalize(path.join(ROOT, urlPath));
	if (!file.startsWith(ROOT)) return sendJson(res, 403, { error: 'forbidden' });
	if (fs.existsSync(file) && fs.statSync(file).isDirectory()) file = path.join(file, 'index.html');
	if (!fs.existsSync(file)) { res.writeHead(404); return res.end('not found'); }
	const size = fs.statSync(file).size;
	const headers = { 'content-type': MIME[path.extname(file)] || 'application/octet-stream', 'accept-ranges': 'bytes', 'cache-control': 'no-cache' };
	const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
	if (range) {
		let start = range[1] === '' ? size - Number(range[2]) : Number(range[1]);
		let end = range[1] !== '' && range[2] !== '' ? Number(range[2]) : size - 1;
		end = Math.min(end, size - 1);
		if (start > end || start < 0) { res.writeHead(416, { 'content-range': `bytes */${size}` }); return res.end(); }
		res.writeHead(206, { ...headers, 'content-range': `bytes ${start}-${end}/${size}`, 'content-length': end - start + 1 });
		if (req.method === 'HEAD') return res.end();
		return fs.createReadStream(file, { start, end }).pipe(res);
	}
	res.writeHead(200, { ...headers, 'content-length': size });
	if (req.method === 'HEAD') return res.end();
	fs.createReadStream(file).pipe(res);
}

// ---- Microsoft / Xbox Live / Minecraft services -------------------------------------------
const sessions = new Map(); // sid -> { deviceCode, expires }

async function postForm(url, form) {
	const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(form) });
	return { status: r.status, body: await r.json().catch(() => ({})) };
}
async function postJson(url, body, extra = {}) {
	const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json', ...extra }, body: JSON.stringify(body) });
	return { status: r.status, body: await r.json().catch(() => ({})) };
}

async function minecraftLogin(msAccessToken) {
	const xbl = await postJson('https://user.auth.xboxlive.com/user/authenticate', {
		Properties: { AuthMethod: 'RPS', SiteName: 'user.auth.xboxlive.com', RpsTicket: `d=${msAccessToken}` },
		RelyingParty: 'http://auth.xboxlive.com', TokenType: 'JWT'
	});
	if (xbl.status !== 200) throw new Error(`Xbox Live auth failed (${xbl.status})`);
	const uhs = xbl.body.DisplayClaims.xui[0].uhs;

	const xsts = await postJson('https://xsts.auth.xboxlive.com/xsts/authorize', {
		Properties: { SandboxId: 'RETAIL', UserTokens: [xbl.body.Token] },
		RelyingParty: 'rp://api.minecraftservices.com/', TokenType: 'JWT'
	});
	if (xsts.status !== 200) throw new Error(`XSTS failed (${xsts.status}, XErr ${xsts.body.XErr ?? '?'})`);

	const mc = await postJson('https://api.minecraftservices.com/authentication/login_with_xbox', { identityToken: `XBL3.0 x=${uhs};${xsts.body.Token}` });
	if (mc.status === 403) throw new Error('Minecraft services refused this Azure app (403). New apps must be approved by Mojang: https://aka.ms/mce-reviewappid');
	if (mc.status !== 200) throw new Error(`Minecraft login failed (${mc.status})`);
	const auth = { Authorization: `Bearer ${mc.body.access_token}` };

	const ent = await (await fetch('https://api.minecraftservices.com/entitlements/mcstore', { headers: auth })).json().catch(() => ({}));
	const ownsJava = (ent.items || []).some((i) => /^(game|product)_minecraft$/.test(i.name));

	const prof = await fetch('https://api.minecraftservices.com/minecraft/profile', { headers: auth });
	if (prof.status === 404) return { ownsJava, name: null, uuid: null, accessToken: mc.body.access_token, note: 'Account has no Java Edition profile' };
	const p = await prof.json();
	const uuid = p.id.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
	return { ownsJava, name: p.name, uuid, accessToken: mc.body.access_token };
}

async function handleAuth(req, res, route) {
	if (route === '/auth/status') return sendJson(res, 200, { available: Boolean(CLIENT_ID) });
	if (!CLIENT_ID) return sendJson(res, 200, { error: 'Sign-in disabled: start the server with MS_CLIENT_ID set.' });
	if (route === '/auth/device/start' && req.method === 'POST') {
		const r = await postForm('https://login.microsoftonline.com/consumers/oauth2/v2.0/devicecode', { client_id: CLIENT_ID, scope: 'XboxLive.signin offline_access' });
		if (r.status !== 200) return sendJson(res, 200, { error: r.body.error_description || 'device code request failed' });
		const sid = crypto.randomUUID();
		sessions.set(sid, { deviceCode: r.body.device_code, expires: Date.now() + r.body.expires_in * 1000 });
		return sendJson(res, 200, { sid, user_code: r.body.user_code, verification_uri: r.body.verification_uri, message: r.body.message, interval: r.body.interval });
	}
	if (route === '/auth/device/poll' && req.method === 'POST') {
		let body = '';
		for await (const chunk of req) body += chunk;
		const { sid } = JSON.parse(body || '{}');
		const s = sessions.get(sid);
		if (!s || Date.now() > s.expires) return sendJson(res, 200, { error: 'Sign-in expired, start again' });
		const t = await postForm('https://login.microsoftonline.com/consumers/oauth2/v2.0/token', {
			grant_type: 'urn:ietf:params:oauth:grant-type:device_code', client_id: CLIENT_ID, device_code: s.deviceCode
		});
		if (t.body.error === 'authorization_pending') return sendJson(res, 200, { pending: true });
		if (t.body.error === 'slow_down') return sendJson(res, 200, { pending: true, slowDown: true });
		if (t.body.error) { sessions.delete(sid); return sendJson(res, 200, { error: t.body.error_description || t.body.error }); }
		sessions.delete(sid);
		try {
			return sendJson(res, 200, await minecraftLogin(t.body.access_token));
		} catch (e) {
			return sendJson(res, 200, { error: e.message });
		}
	}
	sendJson(res, 404, { error: 'unknown auth route' });
}

http
	.createServer(async (req, res) => {
		const route = new URL(req.url, 'http://x').pathname;
		try {
			if (route.startsWith('/auth/')) return await handleAuth(req, res, route);
			serveStatic(req, res);
		} catch (e) {
			sendJson(res, 500, { error: String(e?.message || e) });
		}
	})
	.listen(PORT, '127.0.0.1', () => {
		console.log(`mc-wasm on http://localhost:${PORT}  (sign-in ${CLIENT_ID ? 'enabled' : 'disabled: set MS_CLIENT_ID'})`);
	});
