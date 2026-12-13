// Launcher backend: Mojang version list, installed versions, installs.
export async function backendAvailable() {
	try {
		return (await fetch('/launcher/progress')).ok;
	} catch {
		return false;
	}
}

export async function getManifest() {
	const r = await fetch('/launcher/manifest');
	const j = await r.json();
	if (!r.ok || j.error) throw new Error(j.error || `HTTP ${r.status}`);
	return j;
}

export async function getInstalled() {
	try {
		const r = await fetch('/launcher/installed');
		return r.ok ? (await r.json()).versions || [] : [];
	} catch {
		return [];
	}
}

export async function install(id, { skipSounds = true, onProgress } = {}) {
	const r = await fetch('/launcher/install', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id, skipSounds }) });
	const j = await r.json();
	if (!r.ok || j.error) throw new Error(j.error || `HTTP ${r.status}`);
	for (;;) {
		await new Promise((res) => setTimeout(res, 400));
		const p = await (await fetch('/launcher/progress')).json();
		onProgress?.(p);
		if (p.state === 'done') return p;
		if (p.state === 'error') throw new Error(p.error || 'Install failed');
	}
}

// Rough support tier from the manifest alone (no download needed). The version JSON decides for real.
//   pre-1.6 (applet-era, LWJGL 2, GL 1/2) = Browsercraft's proven path
//   1.6 – 1.12.2 (LWJGL 2)                 = experimental
//   17w43a / 1.13 onward (LWJGL 3)         = not yet
export function tierFor(v) {
	if (v.type === 'old_alpha') return 'try';
	if (v.type === 'old_beta') return 'best';
	const m = /^1\.(\d+)(?:\.|$)/.exec(v.id);
	if (v.type === 'release' && m) {
		const minor = Number(m[1]);
		return minor < 6 ? 'best' : minor < 13 ? 'try' : 'no';
	}
	// Snapshots and new-style ids (e.g. 26.4): by date. 13w16a was the first 1.6 snapshot, 17w43a the first LWJGL 3 one.
	const t = v.releaseTime || '';
	return t < '2013-04-18' ? 'best' : t < '2017-10-25' ? 'try' : 'no';
}
export const TIER_LABEL = { best: 'Best bet', try: 'Experimental', no: 'Not yet' };
