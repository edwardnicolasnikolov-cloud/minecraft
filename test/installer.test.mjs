// Installer against a local mock of Mojang's servers. The version JSON mirrors the real 1.2.5 and
// 1.8.9 metadata layout (library names, rules, natives); file contents are random bytes, not game files.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { ENDPOINTS, installVersion, listInstalled, libraryDownloads } from '../lib/installer.mjs';

const sha1 = (b) => crypto.createHash('sha1').update(b).digest('hex');
const blob = (n) => crypto.randomBytes(n);

function lib(name, extra = {}) {
	const [g, a, v] = name.split(':');
	const p = `${g.replace(/\./g, '/')}/${a}/${v}/${a}-${v}.jar`;
	return { name, p, ...extra };
}

async function startMock() {
	const files = new Map(); // url path -> Buffer
	const server = http.createServer((req, res) => {
		const b = files.get(req.url);
		if (!b) { res.writeHead(404); return res.end(); }
		res.writeHead(200, { 'content-length': b.length });
		res.end(b);
	});
	await new Promise((r) => server.listen(0, '127.0.0.1', r));
	const base = `http://127.0.0.1:${server.address().port}`;
	return { files, base, close: () => server.close() };
}

test('installs a 1.2.5-shaped version: client + Java libraries, no natives, no LWJGL 2, no assets', async () => {
	const m = await startMock();
	ENDPOINTS.libraries = `${m.base}/libraries/`;
	const libs = [
		lib('net.minecraft:launchwrapper:1.5'), lib('net.sf.jopt-simple:jopt-simple:4.5'), lib('org.ow2.asm:asm-all:4.1'),
		lib('net.java.jinput:jinput:2.0.5'), lib('net.java.jutils:jutils:1.0.0'),
		lib('org.lwjgl.lwjgl:lwjgl:2.9.0', { rules: [{ action: 'allow' }, { action: 'disallow', os: { name: 'osx', version: '^10\\.5\\.\\d$' } }] }),
		lib('org.lwjgl.lwjgl:lwjgl:2.9.1-nightly-20130708-debug3', { rules: [{ action: 'allow', os: { name: 'osx', version: '^10\\.5\\.\\d$' } }] })
	];
	const libraries = libs.map((l) => {
		const b = blob(1000);
		m.files.set(`/libraries/${l.p}`, b);
		const { p, ...rest } = l;
		return { ...rest, downloads: { artifact: { path: p, url: `${m.base}/libraries/${p}`, sha1: sha1(b), size: b.length } } };
	});
	libraries.push({ name: 'org.lwjgl.lwjgl:lwjgl-platform:2.9.0', natives: { linux: 'natives-linux' }, downloads: { classifiers: { 'natives-linux': {} } } });
	libraries.push({ name: 'net.java.jinput:jinput-platform:2.0.5', natives: { linux: 'natives-linux' }, downloads: { classifiers: {} } });
	libraries.push({ name: 'net.java.jinput:jinput-platform:2.0.5', natives: { linux: 'natives-linux' }, downloads: { classifiers: {} } });
	const client = blob(4096);
	m.files.set('/client.jar', client);
	const vjson = Buffer.from(JSON.stringify({
		id: '1.2.5', type: 'release', assets: 'pre-1.6', assetIndex: { id: 'pre-1.6', url: `${m.base}/never-fetched.json` },
		mainClass: 'net.minecraft.launchwrapper.Launch', minecraftArguments: '${auth_player_name} ${auth_session} --gameDir ${game_directory} --assetsDir ${game_assets}',
		javaVersion: { majorVersion: 8 }, downloads: { client: { url: `${m.base}/client.jar`, sha1: sha1(client), size: client.length } }, libraries
	}));
	m.files.set('/1.2.5.json', vjson);

	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcw-'));
	const phases = [];
	await installVersion({ id: '1.2.5', url: `${m.base}/1.2.5.json`, sha1: sha1(vjson) }, root, { progress: (s) => phases.push(s.phase) });
	m.close();

	assert.deepEqual(listInstalled(root), ['1.2.5']);
	assert.equal(sha1(fs.readFileSync(path.join(root, 'versions/1.2.5/1.2.5.jar'))), sha1(client));
	assert.ok(fs.existsSync(path.join(root, 'libraries/net/minecraft/launchwrapper/1.5/launchwrapper-1.5.jar')));
	assert.ok(!fs.existsSync(path.join(root, 'libraries/org/lwjgl')), 'LWJGL 2 is replaced, not downloaded');
	assert.ok(!fs.existsSync(path.join(root, 'assets')), 'pre-1.6 assets are sounds only: skipped');
	assert.ok(phases.includes('done'));
});

test('1.6+ shape: asset index + objects, sounds skipped, checksum failure aborts and leaves version uninstalled', async () => {
	const m = await startMock();
	ENDPOINTS.resources = `${m.base}/res/`;
	const lang = blob(300), snd = blob(5000);
	for (const b of [lang, snd]) m.files.set(`/res/${sha1(b).slice(0, 2)}/${sha1(b)}`, b);
	const index = Buffer.from(JSON.stringify({ objects: {
		'minecraft/lang/de_DE.lang': { hash: sha1(lang), size: lang.length },
		'minecraft/sounds/ambient/cave/cave1.ogg': { hash: sha1(snd), size: snd.length }
	} }));
	m.files.set('/1.8.json', index);
	const client = blob(2048);
	m.files.set('/client189.jar', client);
	const mk = (clientSha) => Buffer.from(JSON.stringify({
		id: '1.8.9', assets: '1.8', assetIndex: { id: '1.8', url: `${m.base}/1.8.json`, sha1: sha1(index) },
		downloads: { client: { url: `${m.base}/client189.jar`, sha1: clientSha, size: client.length } }, libraries: []
	}));
	const good = mk(sha1(client));
	m.files.set('/1.8.9.json', good);

	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcw-'));
	await installVersion({ id: '1.8.9', url: `${m.base}/1.8.9.json`, sha1: sha1(good) }, root, { skipSounds: true });
	assert.ok(fs.existsSync(path.join(root, 'assets/indexes/1.8.json')));
	assert.ok(fs.existsSync(path.join(root, `assets/objects/${sha1(lang).slice(0, 2)}/${sha1(lang)}`)));
	assert.ok(!fs.existsSync(path.join(root, `assets/objects/${sha1(snd).slice(0, 2)}/${sha1(snd)}`)));

	const bad = mk('0'.repeat(40));
	m.files.set('/bad.json', bad);
	const root2 = fs.mkdtempSync(path.join(os.tmpdir(), 'mcw-'));
	await assert.rejects(installVersion({ id: '1.8.9', url: `${m.base}/bad.json`, sha1: sha1(bad) }, root2), /checksum/);
	assert.deepEqual(listInstalled(root2), [], 'no version JSON written on failure');
	m.close();
});

test('libraryDownloads matches the real 1.8.9 rule shapes', () => {
	const v = { libraries: [
		{ name: 'tv.twitch:twitch:6.5', downloads: { artifact: { path: 'tv/twitch/twitch/6.5/twitch-6.5.jar', sha1: 'x', size: 1 } } },
		{ name: 'tv.twitch:twitch-platform:6.5', rules: [{ action: 'allow' }, { action: 'disallow', os: { name: 'linux' } }], natives: { linux: 'natives-linux' } },
		{ name: 'tv.twitch:twitch-external-platform:4.5', rules: [{ action: 'allow', os: { name: 'windows' } }], natives: { windows: 'natives-windows-${arch}' } },
		{ name: 'org.lwjgl.lwjgl:lwjgl-platform:2.9.4-nightly-20150209', rules: [{ action: 'allow' }, { action: 'disallow', os: { name: 'osx' } }], natives: { linux: 'natives-linux' }, downloads: { artifact: { path: 'p', sha1: 'y', size: 1 } } }
	] };
	assert.deepEqual(libraryDownloads(v).map((f) => f.path), ['libraries/tv/twitch/twitch/6.5/twitch-6.5.jar']);
});
