// Read-only access to the user's own .minecraft folder.
// Chromium: File System Access API (lazy, handle can be remembered between visits).
// Firefox/Safari: <input webkitdirectory> (the browser enumerates the folder up front).

export class HandleSource {
	constructor(root) { this.root = root; this.name = root.name; }
	async get(relPath) {
		const parts = relPath.split('/').filter(Boolean);
		let dir = this.root;
		try {
			for (const p of parts.slice(0, -1)) dir = await dir.getDirectoryHandle(p);
			return await (await dir.getFileHandle(parts.at(-1))).getFile();
		} catch {
			return null;
		}
	}
	async listVersions() {
		const out = [];
		try {
			const versions = await this.root.getDirectoryHandle('versions');
			for await (const [name, h] of versions.entries()) {
				if (h.kind === 'directory' && (await this.get(`versions/${name}/${name}.json`))) out.push(name);
			}
		} catch { /* no versions folder */ }
		return out.sort(compareVersionIds);
	}
}

export class FileListSource {
	constructor(fileList) {
		this.map = new Map();
		for (const f of fileList) {
			// webkitRelativePath = "<picked folder>/versions/1.2.5/1.2.5.json"
			const rel = f.webkitRelativePath.split('/').slice(1).join('/');
			this.map.set(rel, f);
		}
		this.name = fileList[0]?.webkitRelativePath.split('/')[0] || 'folder';
	}
	async get(relPath) { return this.map.get(relPath) || null; }
	async listVersions() {
		const out = new Set();
		for (const k of this.map.keys()) {
			const m = /^versions\/([^/]+)\/\1\.json$/.exec(k);
			if (m) out.add(m[1]);
		}
		return [...out].sort(compareVersionIds);
	}
}

export function compareVersionIds(a, b) {
	const pa = a.split(/[.\-_]/).map((x) => (isNaN(+x) ? x : +x));
	const pb = b.split(/[.\-_]/).map((x) => (isNaN(+x) ? x : +x));
	for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
		if (pa[i] === pb[i]) continue;
		if (pa[i] === undefined) return -1;
		if (pb[i] === undefined) return 1;
		if (typeof pa[i] === 'number' && typeof pb[i] === 'number') return pa[i] - pb[i];
		return String(pa[i]).localeCompare(String(pb[i]));
	}
	return 0;
}

// Remember the picked directory handle so the next visit only needs a permission prompt.
const DB = 'mc-wasm';
function idb() {
	return new Promise((res, rej) => {
		const r = indexedDB.open(DB, 1);
		r.onupgradeneeded = () => r.result.createObjectStore('handles');
		r.onsuccess = () => res(r.result);
		r.onerror = () => rej(r.error);
	});
}
export async function saveHandle(handle) {
	try {
		const db = await idb();
		await new Promise((res, rej) => {
			const tx = db.transaction('handles', 'readwrite');
			tx.objectStore('handles').put(handle, 'mcdir');
			tx.oncomplete = res; tx.onerror = () => rej(tx.error);
		});
	} catch { /* storage unavailable: user just picks again */ }
}
export async function loadHandle() {
	try {
		const db = await idb();
		return await new Promise((res) => {
			const r = db.transaction('handles').objectStore('handles').get('mcdir');
			r.onsuccess = () => res(r.result || null);
			r.onerror = () => res(null);
		});
	} catch {
		return null;
	}
}

// Game files served by the launcher backend (server.mjs on desktop, LocalServer.swift in the iOS app)
// at /user/<path>: the launcher's own game folder, or on iOS an imported folder.
export const isNativeApp = Boolean(window.webkit?.messageHandlers?.native);

export class ServerSource {
	constructor(name = 'App storage') { this.name = name; }
	async get(relPath) {
		const r = await fetch('/user/' + relPath.split('/').map(encodeURIComponent).join('/'));
		if (!r.ok) return null;
		return await r.blob(); // Blob has size, text(), arrayBuffer(), like File
	}
	async listVersions() {
		const r = await fetch('/user-list/versions');
		return r.ok ? ((await r.json()).versions || []).sort(compareVersionIds) : [];
	}
}

export async function serverFolderStatus() {
	try {
		const r = await fetch('/user-list/status');
		return r.ok ? await r.json() : null;
	} catch {
		return null;
	}
}

export async function useManagedFolder() {
	await fetch('/user-list/use-managed', { method: 'POST' }).catch(() => {});
}

export function nativePickFolder() {
	window.webkit.messageHandlers.native.postMessage({ cmd: 'pickFolder' });
}
