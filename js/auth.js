// Browser side of Microsoft sign-in. The Xbox Live endpoints send no CORS headers, so the
// token exchange runs in server.mjs on your own machine; tokens never go to a third party.

export async function authAvailable() {
	try {
		const r = await fetch('/auth/status');
		if (!r.ok) return { available: false };
		return await r.json();
	} catch {
		return { available: false };
	}
}

export async function signIn({ onCode, signal } = {}) {
	const start = await (await fetch('/auth/device/start', { method: 'POST' })).json();
	if (start.error) throw new Error(start.error);
	onCode?.(start); // { user_code, verification_uri, message }
	let interval = (start.interval || 5) * 1000;
	for (;;) {
		if (signal?.aborted) throw new Error('Sign-in cancelled');
		await new Promise((r) => setTimeout(r, interval));
		const res = await (
			await fetch('/auth/device/poll', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ sid: start.sid })
			})
		).json();
		if (res.pending) { if (res.slowDown) interval += 5000; continue; }
		if (res.error) throw new Error(res.error);
		return res; // { name, uuid, accessToken, ownsJava }
	}
}
