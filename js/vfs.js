// Moving the user's files into CheerpJ's virtual file system.
//   /files/  IndexedDB, persistent, writable by Java. Jars go here once and are reused next visit.
//   /str/    in-memory, written from JS with cheerpOSAddStringFile, read-only for Java. Used for assets.
// Must only be called after cheerpjInit() has resolved.

// Same low-level calls Browsercraft uses to put client.jar into /files/.
function writeFilesPath(path, bytes) {
	return new Promise((resolve, reject) => {
		const fds = [];
		try {
			cheerpOSOpen(fds, path, 'w', (fd) => {
				if (fd < 0) return reject(new Error(`cheerpOSOpen failed for ${path}`));
				cheerpOSWrite(fds, fd, bytes, 0, bytes.length, () => cheerpOSClose(fds, fd, resolve));
			});
		} catch (e) {
			reject(e);
		}
	});
}

async function existingSize(path) {
	try {
		const blob = await cjFileBlob(path);
		return blob ? blob.size : -1;
	} catch {
		return -1;
	}
}

export async function putFile(path, file, { skipIfSameSize = true } = {}) {
	if (path.startsWith('/str/')) {
		cheerpOSAddStringFile(path, new Uint8Array(await file.arrayBuffer()));
		return 'written';
	}
	if (skipIfSameSize && (await existingSize(path)) === file.size) return 'cached';
	await writeFilesPath(path, new Uint8Array(await file.arrayBuffer()));
	return 'written';
}

// Copies the asset index and its objects into /str/assets (or a virtual/legacy tree for 1.6 - 1.7.2).
// Sound files are skipped by default: there is no OpenAL implementation for CheerpJ yet.
export async function importAssets(source, indexId, { skipSounds = true, onProgress = () => {} } = {}) {
	const indexFile = await source.get(`assets/indexes/${indexId}.json`);
	if (!indexFile) return { missingIndex: true, copied: 0, missing: 0 };
	const indexText = await indexFile.text();
	cheerpOSAddStringFile(`/str/assets/indexes/${indexId}.json`, indexText);
	const index = JSON.parse(indexText);
	const virtual = index.virtual || index.map_to_resources;
	const entries = Object.entries(index.objects || {}).filter(([p]) => !(skipSounds && p.endsWith('.ogg')));
	let copied = 0, missing = 0;
	for (const [p, { hash }] of entries) {
		const f = await source.get(`assets/objects/${hash.slice(0, 2)}/${hash}`);
		if (!f) { missing++; continue; }
		const bytes = new Uint8Array(await f.arrayBuffer());
		cheerpOSAddStringFile(`/str/assets/objects/${hash.slice(0, 2)}/${hash}`, bytes);
		if (virtual) cheerpOSAddStringFile(`/str/assets/virtual/${indexId}/${p}`, bytes);
		copied++;
		if (copied % 50 === 0) onProgress(copied, entries.length);
	}
	return { copied, missing, virtual: Boolean(virtual), virtualDir: virtual ? `/str/assets/virtual/${indexId}` : null };
}
