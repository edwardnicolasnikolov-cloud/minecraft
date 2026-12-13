import { loadVersion } from './version.js';
import { HandleSource, FileListSource, ServerSource, isNativeApp, serverFolderStatus, useManagedFolder, nativePickFolder, compareVersionIds, saveHandle } from './sources.js';
import { authStatus, getAccount, signIn, signOut, setClientId, refresh } from './auth.js';
import { backendAvailable, getManifest, install, tierFor, TIER_LABEL } from './api.js';
import { runGame, UserError } from './launch.js';
import { setupTouch, sendKey } from './input.js';
import { eaglerStatus, removeEagler, pickEagler, uploadEagler } from './eagler.js';

const $ = (id) => document.getElementById(id);

// ---------- persisted settings ----------
const store = {
	get(k, d) { try { const v = localStorage.getItem('mcwasm.' + k); return v === null ? d : JSON.parse(v); } catch { return d; } },
	set(k, v) { try { localStorage.setItem('mcwasm.' + k, JSON.stringify(v)); } catch { /* private mode */ } }
};
const settings = {
	skipSounds: store.get('skipSounds', true),
	touchMode: store.get('touchMode', 'auto'),
	sens: store.get('sens', 1.6),
	force: store.get('force', false),
	legacyDirect: store.get('legacyDirect', false),
	mainOverride: store.get('mainOverride', ''),
	offlineName: store.get('offlineName', 'Player'),
	offlineAck: store.get('offlineAck', false)
};
const saveSetting = (k, v) => { settings[k] = v; store.set(k, v); };

const state = {
	backend: false,
	account: { signedIn: false },
	auth: { available: false },
	manifest: null,
	installed: new Set(),
	source: null, // where game files are read from
	importedName: null, // set when using an imported .minecraft
	selected: store.get('version', '1.2.5'),
	filter: 'release',
	busy: false,
	engine: store.get('engine', 'java'), // 'java' (CheerpJ, unmodified client) | 'eagler' (user-built EaglercraftX)
	eagler: { installed: false }
};

// ---------- console capture (Java output from CheerpJ lands here too) ----------
const logEl = $('log');
const MAX_LINES = 3000;
function pushLog(text, isErr) {
	const line = document.createElement('div');
	if (isErr) line.className = 'e';
	line.textContent = text;
	logEl.appendChild(line);
	while (logEl.childNodes.length > MAX_LINES) logEl.removeChild(logEl.firstChild);
	if (!$('sheet-console').hidden) logEl.scrollTop = logEl.scrollHeight;
}
const fmt = (a) => (a instanceof Error ? a.stack || a.message : typeof a === 'string' ? a : (() => { try { return JSON.stringify(a).slice(0, 800); } catch { return String(a); } })());
for (const k of ['log', 'info', 'warn', 'error']) {
	const orig = console[k].bind(console);
	console[k] = (...args) => { orig(...args); pushLog(args.map(fmt).join(' '), k === 'error' || k === 'warn'); };
}
window.addEventListener('error', (e) => pushLog(`Uncaught: ${e.message}`, true));
window.addEventListener('unhandledrejection', (e) => pushLog(`Unhandled: ${fmt(e.reason)}`, true));
const log = (msg, err = false) => (err ? console.error : console.log)(`[launcher] ${msg}`);

// ---------- toast ----------
let toastTimer;
function toast(msg, ms = 4500) {
	const t = $('toast');
	t.textContent = msg;
	t.hidden = false;
	clearTimeout(toastTimer);
	toastTimer = setTimeout(() => (t.hidden = true), ms);
}

// ---------- sheets ----------
function openSheet(name) {
	document.querySelectorAll('.sheet').forEach((s) => (s.hidden = true));
	$('scrim').hidden = false;
	$(`sheet-${name}`).hidden = false;
	({ versions: renderVersions, account: renderAccount, settings: renderSettings, console: () => (logEl.scrollTop = logEl.scrollHeight) })[name]?.();
}
function closeSheets() {
	document.querySelectorAll('.sheet').forEach((s) => (s.hidden = true));
	$('scrim').hidden = true;
}
document.addEventListener('click', (e) => {
	const opener = e.target.closest('[data-sheet]');
	if (!opener) return;
	e.preventDefault();
	openSheet(opener.id === 'version-card' && state.engine === 'eagler' ? 'settings' : opener.dataset.sheet);
});
$('scrim').onclick = closeSheets;
document.querySelectorAll('.grab').forEach((g) => (g.onclick = closeSheets));
document.querySelectorAll('.sheet').forEach((sheet) => {
	const done = document.createElement('button');
	done.className = 'sheet-done';
	done.textContent = 'Done';
	done.onclick = closeSheets;
	sheet.prepend(done);
});

// ---------- data ----------
const manifestEntry = (id) => state.manifest?.versions.find((v) => v.id === id) || null;
const tierOf = (id) => { const e = manifestEntry(id); return e ? tierFor(e) : 'try'; };
async function refreshInstalled() {
	try {
		state.installed = new Set(state.source ? await state.source.listVersions() : []);
	} catch (e) {
		log(`Could not list installed versions: ${e.message}`, true);
	}
}
async function refreshAccount() {
	state.account = await getAccount();
	state.auth = await authStatus();
}

// ---------- rendering ----------
const fmtDate = (t) => { try { return new Date(t).toLocaleDateString(undefined, { year: 'numeric', month: 'short' }); } catch { return ''; } };
const who = () => (state.account.ownsJava && state.account.name ? `as ${state.account.name}` : settings.offlineAck ? `offline as ${settings.offlineName}` : 'sign in or go offline to play');

function renderTop() {
	const a = state.account;
	const online = a.signedIn && a.name;
	$('chip-name').textContent = online ? a.name : settings.offlineAck ? `${settings.offlineName} · offline` : 'Sign in';
	$('chip-avatar').textContent = online ? a.name[0].toUpperCase() : settings.offlineAck ? (settings.offlineName[0] || 'P').toUpperCase() : '?';
}

function renderEngine() {
	document.querySelectorAll('#engine button').forEach((b) => b.classList.toggle('on', b.dataset.e === state.engine));
}
document.querySelectorAll('#engine button').forEach((b) => (b.onclick = () => { state.engine = b.dataset.e; store.set('engine', state.engine); renderAll(); }));

function renderEaglerHero() {
	const e = state.eagler;
	document.querySelector('.vc-label').textContent = 'EaglercraftX';
	$('vc-id').textContent = '1.8.8';
	$('vc-meta').textContent = e.installed ? `your build · ${(e.size / 1048576).toFixed(1)} MB` : 'not imported';
	const badge = $('vc-badge');
	badge.textContent = e.installed ? 'Ready' : 'Import';
	badge.className = `badge ${e.installed ? '' : 'try'}`;
	const play = $('play');
	play.classList.toggle('busy', state.busy);
	play.disabled = state.busy;
	$('play-label').textContent = e.installed ? 'Play' : 'Import build';
	const st = $('status');
	st.classList.remove('warn');
	st.textContent = e.unavailable ? 'EaglercraftX needs the launcher app or local server.' : e.installed ? `Runs your own build · ${who()}` : 'Compile it from your own 1.8.8 files, then import it (Settings).';
}

function renderHero() {
	renderEngine();
	if (state.engine === 'eagler') return renderEaglerHero();
	const id = state.selected;
	const e = manifestEntry(id);
	const tier = tierOf(id);
	const installed = state.installed.has(id);
	$('vc-id').textContent = id;
	$('vc-meta').textContent = e ? fmtDate(e.releaseTime) : installed ? 'installed' : '';
	document.querySelector('.vc-label').textContent = e ? { release: 'Release', snapshot: 'Snapshot', old_beta: 'Beta', old_alpha: 'Alpha' }[e.type] || e.type : 'Version';
	const badge = $('vc-badge');
	badge.textContent = TIER_LABEL[tier];
	badge.className = `badge ${tier === 'best' ? '' : tier}`;

	const play = $('play');
	play.classList.toggle('busy', state.busy);
	play.disabled = state.busy;
	$('play-label').textContent = state.busy ? 'Working' : installed || !state.backend ? 'Play' : 'Install & Play';

	const st = $('status');
	st.classList.remove('warn');
	if (state.busy) st.textContent = '';
	else if (tier === 'no' && !settings.force) { st.textContent = 'Needs LWJGL 3 / OpenGL 3 in the browser: not possible yet.'; st.classList.add('warn'); }
	else if (installed) st.textContent = `Installed${state.importedName ? ` in ${state.importedName}` : ''} · ${who()}`;
	else if (!state.backend) st.textContent = 'Import your .minecraft folder in Settings to play.';
	else if (!state.account.ownsJava) st.textContent = 'Sign in to download it, or import your .minecraft folder.';
	else st.textContent = 'Downloads from Mojang, then starts.';
}

function renderVersions() {
	const list = $('v-list');
	const q = $('v-search').value.trim().toLowerCase();
	document.querySelectorAll('#v-filter button').forEach((b) => b.classList.toggle('on', b.dataset.f === state.filter));
	let items = [];
	if (state.filter === 'installed') {
		items = [...state.installed].sort(compareVersionIds).reverse().map((id) => manifestEntry(id) || { id, type: 'custom' });
	} else if (state.manifest) {
		const types = state.filter === 'old' ? ['old_alpha', 'old_beta'] : [state.filter];
		items = state.manifest.versions.filter((v) => types.includes(v.type));
	}
	if (q) items = items.filter((v) => v.id.toLowerCase().includes(q));
	const shown = items.slice(0, 250);
	list.replaceChildren(...shown.map((v) => {
		const li = document.createElement('li');
		const tier = v.type === 'custom' ? 'try' : tierFor(v);
		const has = state.installed.has(v.id);
		li.className = v.id === state.selected ? 'sel' : '';
		const vid = document.createElement('span');
		vid.className = 'vid';
		vid.textContent = v.id;
		const d = document.createElement('span');
		d.className = 'vdate';
		d.textContent = v.releaseTime ? fmtDate(v.releaseTime) : v.type;
		vid.appendChild(d);
		const badge = document.createElement('span');
		badge.className = `badge ${tier === 'best' ? '' : tier}`;
		badge.textContent = TIER_LABEL[tier];
		const vs = document.createElement('span');
		vs.className = `vstate ${has ? '' : 'get'}`;
		vs.textContent = has ? 'Installed' : state.backend ? 'Get' : '';
		li.append(vid, badge, vs);
		li.onclick = () => { state.selected = v.id; store.set('version', v.id); closeSheets(); renderHero(); };
		return li;
	}));
	$('v-note').textContent = !state.manifest && state.filter !== 'installed'
		? state.backend ? 'Couldn\'t load Mojang\'s version list (offline?). Installed versions still work.' : 'The version list needs the launcher app or local server.'
		: items.length > shown.length ? `Showing ${shown.length} of ${items.length}. Search to narrow down.` : items.length ? '' : 'Nothing here yet.';
}
$('v-search').oninput = renderVersions;
document.querySelectorAll('#v-filter button').forEach((b) => (b.onclick = () => { state.filter = b.dataset.f; renderVersions(); }));

function renderAccount() {
	const a = state.account;
	$('acct-in').hidden = !a.signedIn;
	$('acct-out').hidden = Boolean(a.signedIn);
	if (a.signedIn) {
		$('acct-name').textContent = a.name || 'No Java profile';
		$('acct-avatar').textContent = (a.name || '?')[0].toUpperCase();
		const owns = $('acct-owns');
		owns.textContent = a.ownsJava ? '✓ Owns Minecraft: Java Edition' : '✗ No Java Edition license on this account';
		owns.className = `owns ${a.ownsJava ? '' : 'no'}`;
	}
	$('ms-ready').hidden = !state.auth.available;
	$('ms-setup').hidden = Boolean(state.auth.available) || !state.backend;
	$('offline-name').value = settings.offlineName;
	$('offline-ack').checked = settings.offlineAck;
}

function renderSettings() {
	$('files-where').textContent = state.importedName ? `Imported folder: ${state.importedName}` : state.backend ? 'App storage (downloaded by this launcher)' : 'No folder yet';
	$('use-managed').hidden = !state.importedName || !state.backend;
	$('skip-sounds').checked = settings.skipSounds;
	document.querySelectorAll('#touch-mode button').forEach((b) => b.classList.toggle('on', b.dataset.v === settings.touchMode));
	$('sens').value = settings.sens;
	$('force').checked = settings.force;
	$('legacy-direct').checked = settings.legacyDirect;
	$('main-override').value = settings.mainOverride;
	$('client-msg').textContent = state.auth.clientIdSet ? 'Saved ✓' : '';
	const e = state.eagler;
	$('eagler-where').textContent = e.unavailable ? 'Needs the launcher app or local server' : e.installed ? `${e.name} · ${(e.size / 1048576).toFixed(1)} MB` : 'Not imported';
	$('eagler-remove').hidden = !e.installed;
}
const renderAll = () => { renderTop(); renderHero(); };

// ---------- account actions ----------
$('signin').onclick = async () => {
	$('signin').disabled = true;
	try {
		state.account = await signIn({
			onCode: (c) => {
				$('devcode').hidden = false;
				$('code-text').textContent = c.user_code;
				$('code-uri').textContent = (c.verification_uri || 'https://microsoft.com/link').replace(/^https?:\/\/(www\.)?/, '');
				$('code-open').onclick = () => window.open(c.verification_uri, '_blank');
				$('code-copy').onclick = () => navigator.clipboard?.writeText(c.user_code).then(() => toast('Code copied'), () => {});
			}
		});
		log(`Signed in as ${state.account.name || '(no profile)'}; Java Edition ${state.account.ownsJava ? 'owned' : 'NOT owned'}.`);
		toast(state.account.ownsJava ? `Signed in as ${state.account.name}` : 'Signed in, but this account does not own Java Edition.');
	} catch (e) {
		log(`Sign-in: ${e.message}`, true);
		toast(e.message, 8000);
	}
	$('devcode').hidden = true;
	$('signin').disabled = false;
	renderAccount();
	renderAll();
};
$('signout').onclick = async () => { await signOut(); await refreshAccount(); renderAccount(); renderAll(); };
$('offline-name').oninput = (e) => { saveSetting('offlineName', e.target.value.trim().replace(/[^A-Za-z0-9_]/g, '').slice(0, 16) || 'Player'); renderAll(); };
$('offline-ack').onchange = (e) => { saveSetting('offlineAck', e.target.checked); renderAll(); };

// ---------- settings actions ----------
$('skip-sounds').onchange = (e) => saveSetting('skipSounds', e.target.checked);
document.querySelectorAll('#touch-mode button').forEach((b) => (b.onclick = () => { saveSetting('touchMode', b.dataset.v); renderSettings(); }));
$('sens').oninput = (e) => saveSetting('sens', Number(e.target.value));
$('force').onchange = (e) => { saveSetting('force', e.target.checked); renderHero(); };
$('legacy-direct').onchange = (e) => saveSetting('legacyDirect', e.target.checked);
$('main-override').onchange = (e) => saveSetting('mainOverride', e.target.value.trim());
$('client-save').onclick = async () => {
	if (!state.backend) return toast('Sign-in needs the launcher app or the local server.');
	const r = await setClientId($('client-id').value.trim());
	if (r.error) { $('client-msg').textContent = r.error; return; }
	$('client-id').value = '';
	await refreshAccount();
	renderSettings();
	toast(state.auth.available ? 'Sign-in enabled. Open Account to sign in.' : 'Client ID cleared.');
};

$('eagler-import').onclick = () => pickEagler($('eagler-file'));
$('eagler-file').onchange = async (ev) => {
	const f = ev.target.files[0];
	ev.target.value = '';
	if (!f) return;
	toast(`Importing ${f.name}…`);
	try { onEaglerImported(await uploadEagler(f)); } catch (e) { toast(e.message, 7000); log(`EaglercraftX import: ${e.message}`, true); }
};
window.__nativeEaglerImported = (res) => (res.error ? (toast(res.error, 7000), log(`EaglercraftX import: ${res.error}`, true)) : onEaglerImported(res));
function onEaglerImported(st) {
	state.eagler = st;
	state.engine = 'eagler';
	store.set('engine', 'eagler');
	log(`EaglercraftX build imported: ${st.name} (${(st.size / 1048576).toFixed(1)} MB)`);
	toast('EaglercraftX build imported');
	renderSettings();
	renderAll();
}
$('eagler-remove').onclick = async () => { state.eagler = await removeEagler(); renderSettings(); renderAll(); };

$('import').onclick = async () => {
	if (isNativeApp) return nativePickFolder(); // Swift shows the Files picker, then calls __nativeFolderPicked
	if (window.showDirectoryPicker) {
		try {
			const h = await showDirectoryPicker({ id: 'mcdir', mode: 'read' });
			await saveHandle(h);
			await useImported(new HandleSource(h));
		} catch (e) { if (e.name !== 'AbortError') toast(e.message); }
	} else {
		$('picker-fallback').click();
	}
};
$('picker-fallback').onchange = (e) => e.target.files.length && useImported(new FileListSource(e.target.files));
window.__nativeFolderPicked = async (name) => { state.importedName = name; state.source = new ServerSource(name); await afterSourceChange(); };
async function useImported(source) {
	state.source = source;
	state.importedName = source.name;
	await afterSourceChange();
}
$('use-managed').onclick = async () => {
	await useManagedFolder();
	state.source = new ServerSource();
	state.importedName = null;
	await afterSourceChange();
};
async function afterSourceChange() {
	await refreshInstalled();
	if (!state.installed.has(state.selected) && state.installed.size) {
		state.selected = state.installed.has('1.2.5') ? '1.2.5' : [...state.installed].sort(compareVersionIds).at(-1);
		store.set('version', state.selected);
	}
	log(`Game files: ${state.importedName || 'app storage'} (${state.installed.size} version${state.installed.size === 1 ? '' : 's'})`);
	toast(`${state.installed.size} installed version${state.installed.size === 1 ? '' : 's'} found`);
	renderSettings();
	renderAll();
}

// ---------- play ----------
const showInstall = (on) => ($('install').hidden = !on);
function renderInstall(p) {
	const pct = p.total ? Math.round((p.done / p.total) * 100) : 0;
	$('install-fill').style.width = `${pct}%`;
	const mb = (n) => (n / 1048576).toFixed(1);
	$('install-text').textContent = p.phase === 'files' ? `Downloading ${p.done}/${p.total} files · ${mb(p.bytes || 0)} of ${mb(p.totalBytes || 0)} MB` : `${p.phase || 'Preparing'}…`;
}

async function credentials() {
	let a = state.account;
	if (a.signedIn && a.ownsJava && a.name) {
		if (a.expiresAt && a.expiresAt < Date.now() + 60_000) {
			const r = await refresh();
			if (!r.error) state.account = a = r;
			else log(`Token refresh failed: ${r.error}`, true);
		}
		return { username: a.name, uuid: a.uuid, accessToken: a.accessToken, userType: 'msa' };
	}
	if (settings.offlineAck) return { username: settings.offlineName };
	openSheet('account');
	throw new UserError('Sign in, or confirm ownership under Offline singleplayer, to play.');
}

async function playEagler() {
	if (!state.eagler.installed) {
		openSheet('settings');
		throw new UserError('Import your EaglercraftX build first (Settings › EaglercraftX 1.8 build).');
	}
	if (!(state.account.ownsJava || settings.offlineAck)) {
		openSheet('account');
		throw new UserError('Sign in, or confirm you own Java Edition under Offline singleplayer, to play.');
	}
	closeSheets();
	document.body.classList.add('in-game');
	$('launcher').hidden = true;
	$('game').hidden = false;
	$('game').classList.add('eagler');
	$('boot').hidden = false;
	$('boot-text').textContent = 'Loading EaglercraftX…';
	gameStarted = true;
	const frame = $('eagler-frame');
	frame.hidden = false;
	frame.onload = () => { $('boot').hidden = true; frame.focus(); log('EaglercraftX loaded.'); };
	frame.src = `/eagler/client.html?t=${state.eagler.importedAt || 0}`;
}

$('play').onclick = async () => {
	if (state.busy) return;
	if (state.engine === 'eagler') {
		try { await playEagler(); } catch (e) { toast(e.message, 7000); if (!(e instanceof UserError)) log(e.stack || e.message, true); }
		return;
	}
	const id = state.selected;
	if (tierOf(id) === 'no' && !settings.force) {
		return toast(`${id} can't run in the browser yet (it needs LWJGL 3 / OpenGL 3). Pick a version marked "Best bet".`, 7000);
	}
	state.busy = true;
	renderHero();
	try {
		if (!state.installed.has(id)) {
			if (!state.backend) throw new UserError('Import a .minecraft folder that contains this version (Settings › Game files).');
			if (state.importedName) throw new UserError(`${id} isn't in your imported folder. Switch to app storage in Settings to download it.`);
			if (!state.account.ownsJava) {
				openSheet('account');
				throw new UserError('Downloading the game needs a Microsoft account that owns Java Edition.');
			}
			showInstall(true);
			log(`Installing ${id} from Mojang…`);
			await install(id, { skipSounds: settings.skipSounds, onProgress: renderInstall });
			log(`${id} installed.`);
			await refreshInstalled();
		}
		const creds = await credentials();
		const version = await loadVersion(id, async (vid) => {
			const f = await state.source.get(`versions/${vid}/${vid}.json`);
			if (!f) throw new UserError(`versions/${vid}/${vid}.json is missing`);
			return JSON.parse(await f.text());
		});
		await enterGame(version, creds);
	} catch (e) {
		if (!(e instanceof UserError)) log(e.stack || e.message, true);
		toast(e.message, 7000);
		if (gameStarted) { $('boot').hidden = false; $('boot-text').textContent = `Couldn't start: ${e.message}`; }
		else exitGameView();
	} finally {
		state.busy = false;
		showInstall(false);
		renderHero();
	}
};

// ---------- game view ----------
const touchWanted = () => (settings.touchMode === 'on' ? true : settings.touchMode === 'off' ? false : matchMedia('(pointer: coarse)').matches);

let gameStarted = false;
async function enterGame(version, creds) {
	closeSheets();
	document.body.classList.add('in-game');
	$('launcher').hidden = true;
	$('game').hidden = false;
	$('boot').hidden = false;
	const setStatus = (t) => ($('boot-text').textContent = t);
	const { exit } = await runGame({
		version, source: state.source, creds, display: $('display'), log, setStatus,
		onInit: () => (gameStarted = true),
		opts: { skipSounds: settings.skipSounds, force: settings.force, legacyDirect: settings.legacyDirect, mainOverride: settings.mainOverride }
	});
	gameStarted = true;
	setTimeout(() => ($('boot').hidden = true), 2500);
	if (touchWanted()) startTouch();
	exit.then((code) => {
		log(`Minecraft exited (code ${code}).`, code !== 0);
		$('boot').hidden = false;
		$('boot-text').textContent = `Game closed (code ${code}). Tap ❚❚ → Quit to launcher.`;
	});
}
function startTouch() {
	const t = $('touch');
	if (!t.dataset.ready) { t.dataset.ready = '1'; setupTouch({ displayEl: $('display'), root: t, getSensitivity: () => settings.sens, log }); }
	t.hidden = false;
}
function exitGameView() {
	if (gameStarted) return; // CheerpJ is running; leaving needs a reload
	document.body.classList.remove('in-game');
	$('game').hidden = true;
	$('launcher').hidden = false;
}

$('g-menu').onclick = () => ($('gmenu').hidden = !$('gmenu').hidden);
$('gm-esc').onclick = () => { $('gmenu').hidden = true; sendKey('Escape', true); setTimeout(() => sendKey('Escape', false), 60); };
$('gm-touch').onclick = () => { $('gmenu').hidden = true; if ($('touch').hidden) startTouch(); else $('touch').hidden = true; };
$('gm-console').onclick = () => { $('gmenu').hidden = true; openSheet('console'); };
$('gm-quit').onclick = () => location.reload(); // CheerpJ can only start once per page

$('log-copy').onclick = () => navigator.clipboard?.writeText(logEl.innerText).then(() => toast('Log copied'), () => toast('Copy failed'));
$('log-clear').onclick = () => logEl.replaceChildren();

// ---------- boot ----------
(async () => {
	log(`mc-wasm launcher · ${isNativeApp ? 'iOS app' : 'browser'}`);
	state.backend = await backendAvailable();
	if (state.backend) {
		const st = await serverFolderStatus();
		state.importedName = st?.imported ? st.name : null;
		state.source = new ServerSource(state.importedName || 'App storage');
		await refreshAccount();
		await refreshInstalled();
		state.eagler = await eaglerStatus();
		renderAll();
		try {
			state.manifest = await getManifest();
			log(`Mojang version list: ${state.manifest.versions.length} versions (latest release ${state.manifest.latest?.release}).`);
		} catch (e) {
			log(`Version list unavailable: ${e.message}`, true);
		}
	} else {
		state.eagler = { installed: false, unavailable: true };
		log('No launcher backend (static hosting): import a .minecraft folder to play.');
	}
	renderAll();
})();
