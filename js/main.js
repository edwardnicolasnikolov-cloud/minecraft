import { loadVersion, buildPlan } from './version.js';
import { HandleSource, FileListSource, NativeSource, isNativeApp, nativeFolderStatus, nativePickFolder, saveHandle, loadHandle } from './sources.js';
import { putFile, importAssets } from './vfs.js';
import { authAvailable, signIn } from './auth.js';

const $ = (id) => document.getElementById(id);
const state = { source: null, version: null, account: null, launched: false };

function log(msg, level = 'info') {
	const line = `[${new Date().toLocaleTimeString()}] ${msg}`;
	$('log').textContent += line + '\n';
	$('log').scrollTop = $('log').scrollHeight;
	(level === 'error' ? console.error : console.log)('[mc-wasm]', msg);
}

// ---------- folder ----------
async function useSource(source) {
	state.source = source;
	$('folder-name').textContent = source.name;
	const versions = await source.listVersions();
	const sel = $('version');
	sel.innerHTML = '';
	if (!versions.length) {
		sel.innerHTML = '<option>No versions found</option>';
		sel.disabled = true;
		log('No versions/<id>/<id>.json found. Is this the .minecraft folder?', 'error');
		return;
	}
	for (const v of versions) sel.add(new Option(v, v));
	sel.disabled = false;
	sel.value = versions.includes('1.2.5') ? '1.2.5' : versions[0];
	log(`Found ${versions.length} installed version(s).`);
	await previewVersion(true);
}

// iOS app: Swift presents the Files folder picker and calls back here.
window.__nativeFolderPicked = (name) => useSource(new NativeSource(name));

$('pick').onclick = async () => {
	if (isNativeApp) return nativePickFolder();
	if (window.showDirectoryPicker) {
		try {
			const h = await showDirectoryPicker({ id: 'mcdir', mode: 'read' });
			await saveHandle(h);
			await useSource(new HandleSource(h));
		} catch (e) {
			if (e.name !== 'AbortError') log(e.message, 'error');
		}
	} else {
		$('picker-fallback').click();
	}
};
$('picker-fallback').onchange = (e) => e.target.files.length && useSource(new FileListSource(e.target.files));

(async () => {
	if (isNativeApp) {
		document.body.classList.add('native');
		$('folder-hint').innerHTML = 'Copy your PC\'s <code>.minecraft</code> folder to your device (Files app → On My iPhone/iPad → mc-wasm, or iCloud Drive with "Keep Downloaded"), then choose it here.';
		const s = await nativeFolderStatus();
		if (s.name) {
			$('reuse').hidden = false;
			$('reuse').textContent = `Use last folder (${s.name})`;
			$('reuse').onclick = () => useSource(new NativeSource(s.name));
		}
		return;
	}
	const h = window.showDirectoryPicker ? await loadHandle() : null;
	if (!h) return;
	$('reuse').hidden = false;
	$('reuse').textContent = `Use last folder (${h.name})`;
	$('reuse').onclick = async () => {
		if ((await h.requestPermission({ mode: 'read' })) === 'granted') useSource(new HandleSource(h));
	};
})();

// ---------- version ----------
async function readVersionJson(id) {
	const f = await state.source.get(`versions/${id}/${id}.json`);
	if (!f) throw new Error(`versions/${id}/${id}.json is missing (inheritsFrom a version that is not installed?)`);
	return JSON.parse(await f.text());
}

function currentPlan(extra = {}) {
	const a = state.account;
	return buildPlan(state.version, {
		username: a?.name || $('username').value.trim() || 'Player',
		uuid: a?.uuid,
		accessToken: a?.accessToken || '-',
		userType: a ? 'msa' : 'legacy',
		legacyDirect: $('legacy-direct').checked ? true : undefined,
		...extra
	});
}

async function previewVersion(resetDefaults = true) {
	const id = $('version').value;
	try {
		state.version = await loadVersion(id, readVersionJson);
		if (resetDefaults === true) $('legacy-direct').checked = state.version.assets === 'pre-1.6';
		const plan = currentPlan();
		let missing = 0;
		for (const c of plan.copies) if (!(await state.source.get(c.source))) missing++;
		const box = $('plan');
		box.hidden = false;
		box.className = `plan ${plan.tier}`;
		box.innerHTML = `<span class="tier">${plan.tier}</span> · Java ${plan.javaMajor} (CheerpJ runtime ${plan.cheerpjVersion}) · LWJGL ${plan.lwjgl ?? '?'} · ${plan.copies.length} jars${
			missing ? ` · <b style="color:var(--bad)">${missing} missing: run this version once in the official launcher</b>` : ''
		}<ul>${plan.warnings.map((w) => `<li>${w}</li>`).join('')}</ul>`;
		state.missing = missing;
	} catch (e) {
		log(e.message, 'error');
		state.version = null;
	}
	updateLaunchable();
}
$('version').onchange = () => previewVersion(true);
$('legacy-direct').onchange = () => previewVersion(false);

// ---------- account ----------
(async () => {
	const s = await authAvailable();
	$('ms').hidden = !s.available;
	$('ms-off').hidden = s.available;
})();

$('signin').onclick = async () => {
	$('signin').disabled = true;
	try {
		const acct = await signIn({
			onCode: (c) => {
				$('code').hidden = false;
				$('code').innerHTML = `Open <a href="${c.verification_uri}" target="_blank" rel="noopener">${c.verification_uri}</a> and enter <b>${c.user_code}</b>`;
			}
		});
		$('code').hidden = true;
		if (!acct.ownsJava) {
			$('who').textContent = 'Signed in, but this account does not own Minecraft: Java Edition.';
			log('Ownership check failed: no Java Edition entitlement on this account.', 'error');
		} else if (!acct.name) {
			$('who').textContent = 'Signed in, but the account has no Java profile yet. Create one in the official launcher.';
		} else {
			state.account = acct;
			$('who').textContent = `Signed in as ${acct.name} · ownership verified`;
			$('offline').open = false;
			log(`Signed in as ${acct.name}.`);
		}
	} catch (e) {
		log(`Sign-in: ${e.message}`, 'error');
	}
	$('signin').disabled = false;
	updateLaunchable();
};
$('ack').onchange = updateLaunchable;

function updateLaunchable() {
	const authed = Boolean(state.account) || $('ack').checked;
	$('launch').disabled = state.launched || !state.version || !authed || state.missing > 0;
}

// ---------- launch ----------
async function runtimeFilesPresent() {
	const r = await fetch('/lwjgl/libraries/liblwjgl.so', { method: 'HEAD' }).catch(() => null);
	return r && r.ok;
}

$('launch').onclick = async () => {
	let plan = currentPlan();
	if ($('main-override').value.trim()) plan.mainClass = $('main-override').value.trim();
	if (plan.tier === 'unsupported' && !$('force').checked) {
		log(`Not launching ${plan.id}: ${plan.warnings[0]} Tick "Try unsupported versions anyway" to see where it fails.`, 'error');
		return;
	}
	if (typeof cheerpjInit !== 'function') return log('CheerpJ loader did not load (offline, or blocked by an extension).', 'error');
	if (!(await runtimeFilesPresent())) return log('Runtime files missing. Run: node scripts/setup.mjs', 'error');

	state.launched = true;
	updateLaunchable();
	const progress = $('progress');
	progress.hidden = false;

	try {
		log(`Starting CheerpJ (Java ${plan.cheerpjVersion} runtime)…`);
		// cheerpjInit can run only once per page, so it is configured from this version's plan.
		await cheerpjInit({
			version: plan.cheerpjVersion,
			javaProperties: plan.javaProperties,
			libraries: { 'libGL.so.1': '/app/lwjgl/libraries/libgl4es.so' },
			enableX11: true
		});
		const display = $('display');
		display.classList.add('on');
		await cheerpjCreateDisplay(-1, -1, display);

		progress.max = plan.copies.length;
		let i = 0, cached = 0;
		for (const c of plan.copies) {
			const f = await state.source.get(c.source);
			if ((await putFile(c.target, f)) === 'cached') cached++;
			progress.value = ++i;
		}
		log(`Classpath ready: ${plan.copies.length} jars (${cached} already in browser storage).`);

		if (!plan.legacyDirect && plan.assetIndex) {
			progress.removeAttribute('value');
			const res = await importAssets(state.source, plan.assetIndex, {
				skipSounds: $('skip-sounds').checked,
				onProgress: (n, total) => { progress.max = total; progress.value = n; }
			});
			if (res.missingIndex) log(`Asset index ${plan.assetIndex} not found; the game may lack language files.`, 'error');
			else log(`Assets: ${res.copied} files${res.missing ? `, ${res.missing} missing` : ''}${res.virtual ? ' (legacy virtual layout)' : ''}.`);
			if (res.virtualDir) plan = { ...currentPlan({ virtualAssetsDir: res.virtualDir }), mainClass: plan.mainClass };
		}

		progress.hidden = true;
		log(`java -cp … ${plan.mainClass} ${plan.gameArgs.map((a) => (a === state.account?.accessToken ? '<token>' : a)).join(' ')}`);
		const exit = await cheerpjRunMain(plan.mainClass, plan.classpath, ...plan.gameArgs);
		log(`Java exited with code ${exit}.`, exit === 0 ? 'info' : 'error');
	} catch (e) {
		progress.hidden = true;
		log(`Launch failed: ${e?.message || e}`, 'error');
	}
};

log('Ready. Choose your .minecraft folder.');
