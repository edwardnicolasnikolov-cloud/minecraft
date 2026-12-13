// Boots CheerpJ for one version and runs the unmodified client. cheerpjInit can only run once per
// page, so a second game needs a page reload.
import { buildPlan } from './version.js';
import { putFile, importAssets } from './vfs.js';

export class UserError extends Error {}

export async function runGame({ version, source, creds, opts, log, setStatus, display, onInit = () => {} }) {
	let plan = buildPlan(version, { ...creds, legacyDirect: opts.legacyDirect ? true : undefined });
	if (opts.mainOverride) plan.mainClass = opts.mainOverride;
	for (const w of plan.warnings) log(`Note: ${w}`);
	if (plan.tier === 'unsupported' && !opts.force) {
		throw new UserError(`${plan.id} can't run in the browser yet: ${plan.warnings[0]}`);
	}
	if (typeof cheerpjInit !== 'function') throw new UserError('The Java runtime (CheerpJ) did not load. Check your internet connection and reopen the launcher.');
	const rt = await fetch('/lwjgl/libraries/liblwjgl.so', { method: 'HEAD' }).catch(() => null);
	if (!rt || !rt.ok) throw new UserError('Runtime files are missing from this build (run node scripts/setup.mjs).');

	setStatus('Starting Java…');
	onInit(); // from here on the page hosts a JVM: leaving the game view needs a reload
	log(`CheerpJ: Java ${plan.cheerpjVersion} runtime, ${plan.tier} tier`);
	await cheerpjInit({
		version: plan.cheerpjVersion,
		javaProperties: plan.javaProperties,
		libraries: { 'libGL.so.1': '/app/lwjgl/libraries/libgl4es.so' },
		enableX11: true
	});
	await cheerpjCreateDisplay(-1, -1, display);

	let i = 0, cached = 0;
	for (const c of plan.copies) {
		setStatus(`Loading game files ${++i}/${plan.copies.length}`);
		const f = await source.get(c.source);
		if (!f) throw new UserError(`Missing ${c.source}. Reinstall this version or re-copy the folder.`);
		if ((await putFile(c.target, f)) === 'cached') cached++;
	}
	log(`Classpath: ${plan.copies.length} jars (${cached} already cached in browser storage)`);

	if (!plan.legacyDirect && plan.assetIndex) {
		setStatus('Loading assets…');
		const res = await importAssets(source, plan.assetIndex, {
			skipSounds: opts.skipSounds,
			onProgress: (n, total) => setStatus(`Loading assets ${n}/${total}`)
		});
		if (res.missingIndex) log(`Asset index ${plan.assetIndex} not found: language files may be missing.`, true);
		else log(`Assets: ${res.copied} files${res.missing ? `, ${res.missing} missing` : ''}`);
		if (res.virtualDir) {
			const main = plan.mainClass;
			plan = buildPlan(version, { ...creds, legacyDirect: opts.legacyDirect ? true : undefined, virtualAssetsDir: res.virtualDir });
			plan.mainClass = main;
		}
	}

	setStatus('Launching Minecraft…');
	const shown = plan.gameArgs.map((a) => (creds.accessToken && a.includes(creds.accessToken) ? '<token>' : a));
	log(`java ${plan.mainClass} ${shown.join(' ')}`);
	return { plan, exit: cheerpjRunMain(plan.mainClass, plan.classpath, ...plan.gameArgs) };
}
