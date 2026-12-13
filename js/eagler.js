// EaglercraftX 1.8: plays a build the user compiled from their own 1.8.8 files with the official
// EaglercraftX build tools. Nothing Eaglercraft-related is downloaded or bundled by this launcher.
import { isNativeApp } from './sources.js';

export async function eaglerStatus() {
	try {
		const r = await fetch('/eagler/status');
		return r.ok ? await r.json() : { installed: false, unavailable: true };
	} catch {
		return { installed: false, unavailable: true };
	}
}

export async function removeEagler() {
	return (await fetch('/eagler/remove', { method: 'POST' })).json();
}

// Desktop/browser: upload the picked file to the local backend. iOS: Swift shows the Files picker
// and copies the file itself (no size limit), then calls window.__nativeEaglerImported(status).
export function pickEagler(fileInput) {
	if (isNativeApp) window.webkit.messageHandlers.native.postMessage({ cmd: 'pickEagler' });
	else fileInput.click();
}

export async function uploadEagler(file, onProgress) {
	const r = await fetch('/eagler/import', { method: 'POST', headers: { 'x-file-name': encodeURIComponent(file.name), 'content-type': 'text/html' }, body: file });
	const j = await r.json();
	if (!r.ok || j.error) throw new Error(j.error || `HTTP ${r.status}`);
	return j;
}
