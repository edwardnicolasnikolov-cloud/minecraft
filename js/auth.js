// Microsoft sign-in, via the launcher backend (Xbox Live endpoints send no CORS headers).
const post = async (url, body) =>
	(await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}) })).json();

export async function authStatus() {
	try {
		const r = await fetch('/auth/status');
		return r.ok ? await r.json() : { available: false, backend: false };
	} catch {
		return { available: false, backend: false };
	}
}

export const setClientId = (clientId) => post('/auth/config', { clientId });
export const signOut = () => post('/auth/signout');
export const refresh = () => post('/auth/refresh');

export async function getAccount() {
	try {
		const r = await fetch('/launcher/account');
		return r.ok ? await r.json() : { signedIn: false };
	} catch {
		return { signedIn: false };
	}
}

export async function signIn({ onCode, signal } = {}) {
	const start = await post('/auth/device/start');
	if (start.error) throw new Error(start.error);
	onCode?.(start); // { user_code, verification_uri }
	let interval = (start.interval || 5) * 1000;
	for (;;) {
		if (signal?.aborted) throw new Error('Sign-in cancelled');
		await new Promise((r) => setTimeout(r, interval));
		const res = await post('/auth/device/poll', { sid: start.sid });
		if (res.pending) { if (res.slowDown) interval += 5000; continue; }
		if (res.error) throw new Error(res.error);
		return res; // public account
	}
}
