// Installs a Minecraft version from Mojang's official servers into a launcher-managed folder,
// the way the official launcher does: version JSON, client.jar, libraries, asset index + objects.
// Every file is checked against the SHA-1 Mojang publishes. Callers must gate this on a verified
// Java Edition entitlement (server.mjs does). The Swift port is ios/MCWasm/Installer.swift.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { rulesAllow, parseMavenName } from '../js/version.js';

export const ENDPOINTS = {
	manifest: process.env.MOJANG_MANIFEST || 'https://piston-meta.mojang.com/mc/game/version_manifest_v2.json',
	libraries: process.env.MOJANG_LIBRARIES || 'https://libraries.minecraft.net/',
	resources: process.env.MOJANG_RESOURCES || 'https://resources.download.minecraft.net/'
};

const sha1 = (buf) => crypto.createHash('sha1').update(buf).digest('hex');

async function fetchBytes(url) {
	const r = await fetch(url);
	if (!r.ok) throw new Error(`HTTP ${r.status} for ${url}`);
	return Buffer.from(await r.arrayBuffer());
}

function writeAtomic(file, buf) {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const tmp = `${file}.part-${process.pid}-${Math.random().toString(36).slice(2)}`;
	fs.writeFileSync(tmp, buf);
	fs.renameSync(tmp, file);
}

function alreadyValid(file, expectedSha1, expectedSize) {
	try {
		const st = fs.statSync(file);
		if (expectedSize != null && st.size !== expectedSize) return false;
		return expectedSha1 ? sha1(fs.readFileSync(file)) === expectedSha1 : true;
	} catch {
		return false;
	}
}

// Pure: turns a version JSON into the list of files to fetch (no network). Exported for tests and the Swift port.
export function libraryDownloads(version) {
	const out = [];
	for (const lib of version.libraries || []) {
		if (!rulesAllow(lib.rules)) continue;
		const m = parseMavenName(lib.name);
		if (m.classifier && m.classifier.startsWith('natives-')) continue;
		if (lib.natives && !lib.downloads?.artifact) continue; // native-only (lwjgl-platform, jinput-platform, twitch-platform)
		if (lib.name.startsWith('org.lwjgl.lwjgl:')) continue; // LWJGL 2 is replaced by the bundled 2.9.3 + Wasm natives
		const art = lib.downloads?.artifact;
		const p = art?.path || m.path;
		out.push({ path: `libraries/${p}`, url: art?.url || (lib.url || ENDPOINTS.libraries) + p, sha1: art?.sha1 || null, size: art?.size ?? null });
	}
	// Mojang lists some libraries twice (e.g. jinput-platform in 1.2.5)
	return [...new Map(out.map((f) => [f.path, f])).values()];
}

export function assetDownloads(index, { skipSounds = true } = {}) {
	const seen = new Set();
	const out = [];
	for (const [name, { hash, size }] of Object.entries(index.objects || {})) {
		if (skipSounds && name.endsWith('.ogg')) continue;
		if (seen.has(hash)) continue;
		seen.add(hash);
		const rel = `${hash.slice(0, 2)}/${hash}`;
		out.push({ path: `assets/objects/${rel}`, url: ENDPOINTS.resources + rel, sha1: hash, size });
	}
	return out;
}

async function pool(items, limit, fn) {
	let next = 0;
	const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
		while (next < items.length) {
			const i = next++;
			await fn(items[i], i);
		}
	});
	await Promise.all(workers);
}

// entry: one element of manifest.versions ({ id, url, sha1 }). progress(state) is called often.
export async function installVersion(entry, root, { skipSounds = true, progress = () => {} } = {}) {
	const state = { id: entry.id, phase: 'metadata', done: 0, total: 0, bytes: 0, totalBytes: 0 };
	progress({ ...state });

	const jsonBuf = await fetchBytes(entry.url);
	if (entry.sha1 && sha1(jsonBuf) !== entry.sha1) throw new Error(`Version JSON for ${entry.id} failed its checksum`);
	const version = JSON.parse(jsonBuf.toString('utf8'));

	const files = [];
	const client = version.downloads?.client;
	if (!client) throw new Error(`${entry.id} has no client download`);
	files.push({ path: `versions/${entry.id}/${entry.id}.jar`, url: client.url, sha1: client.sha1, size: client.size });
	files.push(...libraryDownloads(version));

	if (version.assetIndex && version.assets !== 'pre-1.6') {
		state.phase = 'asset index';
		progress({ ...state });
		const idxBuf = await fetchBytes(version.assetIndex.url);
		if (version.assetIndex.sha1 && sha1(idxBuf) !== version.assetIndex.sha1) throw new Error('Asset index failed its checksum');
		writeAtomic(path.join(root, 'assets', 'indexes', `${version.assetIndex.id}.json`), idxBuf);
		files.push(...assetDownloads(JSON.parse(idxBuf.toString('utf8')), { skipSounds }));
	}

	state.phase = 'files';
	state.total = files.length;
	state.totalBytes = files.reduce((n, f) => n + (f.size || 0), 0);
	progress({ ...state });

	await pool(files, 8, async (f) => {
		const dest = path.join(root, f.path);
		if (!alreadyValid(dest, f.sha1, f.size)) {
			let buf;
			for (let attempt = 1; ; attempt++) {
				try {
					buf = await fetchBytes(f.url);
					if (f.sha1 && sha1(buf) !== f.sha1) throw new Error(`checksum mismatch for ${f.path}`);
					break;
				} catch (e) {
					if (attempt >= 3) throw e;
				}
			}
			writeAtomic(dest, buf);
		}
		state.done++;
		state.bytes += f.size || 0;
		progress({ ...state });
	});

	// The version JSON goes last: its presence is what marks a version as installed.
	writeAtomic(path.join(root, 'versions', entry.id, `${entry.id}.json`), jsonBuf);
	state.phase = 'done';
	progress({ ...state });
	return version;
}

export function listInstalled(root) {
	const dir = path.join(root, 'versions');
	try {
		return fs.readdirSync(dir).filter((n) => fs.existsSync(path.join(dir, n, `${n}.json`)));
	} catch {
		return [];
	}
}
