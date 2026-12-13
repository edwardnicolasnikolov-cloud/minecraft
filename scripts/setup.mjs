#!/usr/bin/env node
// Fetches the open-source runtime pieces. Downloads NO Minecraft files.
//   LWJGL 2.9.3 jars (BSD)             -> lwjgl/
//   liblwjgl.so, libgl4es.so (Wasm)    -> lwjgl/libraries/   built by Leaning Technologies for CheerpJ 5.0
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WASM_LIBS = 'https://raw.githubusercontent.com/leaningtech/cheerpj-wasm-libs/cheerpj-5.0';
const MAVEN = 'https://repo1.maven.org/maven2/org/lwjgl/lwjgl';
const GH_LWJGL = 'https://raw.githubusercontent.com/leaningtech/browsercraft/main/static/lwjgl';

const FILES = [
	{ out: 'lwjgl/lwjgl-2.9.3.jar', sha1: '3df168ac74e4a8c96562cdff24ad352e255bf89c', urls: [`${MAVEN}/lwjgl/2.9.3/lwjgl-2.9.3.jar`, `${GH_LWJGL}/lwjgl-2.9.3.jar`] },
	{ out: 'lwjgl/lwjgl_util-2.9.3.jar', sha1: '751f06b62424da056954c67288fd5c494431e350', urls: [`${MAVEN}/lwjgl_util/2.9.3/lwjgl_util-2.9.3.jar`, `${GH_LWJGL}/lwjgl_util-2.9.3.jar`] },
	{ out: 'lwjgl/libraries/liblwjgl.so', sha1: '982c96560ec17ca6f99c7370a839a7d18c123724', urls: [`${WASM_LIBS}/lwjgl2/liblwjgl.so`] },
	{ out: 'lwjgl/libraries/libgl4es.so', sha1: '58e90a2f30cb12b740211def0e6679a0f15eb137', urls: [`${WASM_LIBS}/gl4es/libgl4es.so`] }
];

const sha1 = (buf) => crypto.createHash('sha1').update(buf).digest('hex');

for (const f of FILES) {
	const dest = path.join(ROOT, f.out);
	if (fs.existsSync(dest) && sha1(fs.readFileSync(dest)) === f.sha1) { console.log(`ok      ${f.out}`); continue; }
	let done = false;
	for (const url of f.urls) {
		try {
			const r = await fetch(url);
			if (!r.ok) throw new Error(`HTTP ${r.status}`);
			const buf = Buffer.from(await r.arrayBuffer());
			const got = sha1(buf);
			// Upstream may rebuild the Wasm libs for a CheerpJ point release; warn rather than fail for those.
			if (got !== f.sha1 && f.out.endsWith('.jar')) throw new Error(`sha1 mismatch ${got}`);
			if (got !== f.sha1) console.warn(`warn    ${f.out}: sha1 ${got} differs from the tested build`);
			fs.mkdirSync(path.dirname(dest), { recursive: true });
			fs.writeFileSync(dest, buf);
			console.log(`fetched ${f.out}  (${(buf.length / 1024).toFixed(0)} KB)`);
			done = true;
			break;
		} catch (e) {
			console.warn(`retry   ${f.out}: ${url} -> ${e.message}`);
		}
	}
	if (!done) { console.error(`FAILED  ${f.out}`); process.exitCode = 1; }
}
