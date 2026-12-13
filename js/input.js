// Touch controls (experimental). They synthesize the same DOM keyboard/pointer/mouse events a real
// keyboard and mouse would produce, aimed at CheerpJ's display, so the game sees ordinary input.
//
// When the game grabs the mouse (in-world), dragging on the right side turns the camera and the left
// stick walks. When it releases it (menus, inventory), the whole screen acts as a pointer: tap to click.

const KEYCODE = { KeyW: 87, KeyA: 65, KeyS: 83, KeyD: 68, Space: 32, ShiftLeft: 16, KeyE: 69, KeyQ: 81, Escape: 27, KeyT: 84 };
const KEY = { KeyW: 'w', KeyA: 'a', KeyS: 's', KeyD: 'd', Space: ' ', ShiftLeft: 'Shift', KeyE: 'e', KeyQ: 'q', Escape: 'Escape', KeyT: 't' };

// ---- track whether the game has grabbed the mouse (LWJGL Mouse.setGrabbed -> X11 grab -> pointer lock) ----
let grabbed = false;
const grabListeners = new Set();
const setGrabbed = (g) => { if (g !== grabbed) { grabbed = g; grabListeners.forEach((f) => f(g)); } };
export const onGrabChange = (f) => grabListeners.add(f);
export const isGrabbed = () => grabbed;

(function patchPointerLock() {
	const origReq = Element.prototype.requestPointerLock;
	Element.prototype.requestPointerLock = function (...args) {
		setGrabbed(true);
		try {
			const r = origReq?.apply(this, args);
			return r && typeof r.catch === 'function' ? r.catch(() => {}) : r; // iPhone Safari has no pointer lock
		} catch {
			return undefined;
		}
	};
	const origExit = Document.prototype.exitPointerLock;
	Document.prototype.exitPointerLock = function (...args) {
		setGrabbed(false);
		try { return origExit?.apply(this, args); } catch { return undefined; }
	};
	document.addEventListener('pointerlockchange', () => { if (!document.pointerLockElement) setGrabbed(false); });
})();

// ---- event synthesis ----
let display = null;
let cursor = { x: 0, y: 0 };
const target = () => {
	const a = document.activeElement;
	if (a && display?.contains(a) && a !== document.body) return a;
	const canvases = display?.querySelectorAll('canvas');
	return canvases?.length ? canvases[canvases.length - 1] : display;
};
const rect = () => (target() || document.body).getBoundingClientRect();

export function sendKey(code, down) {
	const ev = new KeyboardEvent(down ? 'keydown' : 'keyup', { key: KEY[code], code, bubbles: true, cancelable: true });
	for (const p of ['keyCode', 'which']) Object.defineProperty(ev, p, { get: () => KEYCODE[code] });
	target()?.dispatchEvent(ev);
}

function sendPointer(kind, { button = 0, buttons = 0, dx = 0, dy = 0 } = {}) {
	const t = target();
	if (!t) return;
	const init = { bubbles: true, cancelable: true, composed: true, view: window, clientX: cursor.x, clientY: cursor.y, screenX: cursor.x, screenY: cursor.y, button, buttons, movementX: dx, movementY: dy };
	// A real mouse produces a pointer event and then a mouse event; send both, in that order.
	t.dispatchEvent(new PointerEvent('pointer' + kind, { ...init, pointerId: 1, pointerType: 'mouse', isPrimary: true }));
	t.dispatchEvent(new MouseEvent('mouse' + kind, init));
}

function moveCursorTo(x, y) {
	const r = rect();
	const nx = Math.min(r.right - 1, Math.max(r.left, x)), ny = Math.min(r.bottom - 1, Math.max(r.top, y));
	const dx = nx - cursor.x, dy = ny - cursor.y;
	cursor = { x: nx, y: ny };
	sendPointer('move', { dx, dy });
}

function moveCursorBy(dx, dy) {
	const r = rect();
	cursor = { x: Math.min(r.right - 1, Math.max(r.left, cursor.x + dx)), y: Math.min(r.bottom - 1, Math.max(r.top, cursor.y + dy)) };
	sendPointer('move', { dx, dy });
}

export function mouseButton(button, down) {
	const bit = button === 2 ? 2 : button === 1 ? 4 : 1;
	sendPointer(down ? 'down' : 'up', { button, buttons: down ? bit : 0 });
	if (!down && button === 2) target()?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: cursor.x, clientY: cursor.y }));
}

function wheel(dir) {
	target()?.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: dir * 100, deltaMode: 0, clientX: cursor.x, clientY: cursor.y }));
}

// ---- touch UI ----
export function setupTouch({ displayEl, root, getSensitivity, log }) {
	display = displayEl;
	const r = rect();
	cursor = { x: r.left + r.width / 2, y: r.top + r.height / 2 };

	const look = root.querySelector('#t-look');
	const stick = root.querySelector('#t-stick');
	const knob = root.querySelector('#t-knob');

	const applyMode = (g) => root.classList.toggle('menu-mode', !g);
	onGrabChange(applyMode);
	applyMode(grabbed);

	// Movement stick -> WASD
	const held = new Set();
	const setKey = (code, on) => {
		if (on && !held.has(code)) { held.add(code); sendKey(code, true); }
		if (!on && held.has(code)) { held.delete(code); sendKey(code, false); }
	};
	let stickId = null;
	const stickMove = (t) => {
		const b = stick.getBoundingClientRect();
		const cx = b.left + b.width / 2, cy = b.top + b.height / 2, max = b.width / 2;
		let dx = t.clientX - cx, dy = t.clientY - cy;
		const len = Math.hypot(dx, dy);
		if (len > max) { dx *= max / len; dy *= max / len; }
		knob.style.transform = `translate(${dx}px, ${dy}px)`;
		const nx = dx / max, ny = dy / max;
		setKey('KeyW', ny < -0.35); setKey('KeyS', ny > 0.35); setKey('KeyA', nx < -0.35); setKey('KeyD', nx > 0.35);
	};
	const stickEnd = () => { stickId = null; knob.style.transform = ''; ['KeyW', 'KeyA', 'KeyS', 'KeyD'].forEach((k) => setKey(k, false)); };
	stick.addEventListener('touchstart', (e) => { e.preventDefault(); const t = e.changedTouches[0]; stickId = t.identifier; stickMove(t); }, { passive: false });
	stick.addEventListener('touchmove', (e) => { e.preventDefault(); for (const t of e.changedTouches) if (t.identifier === stickId) stickMove(t); }, { passive: false });
	stick.addEventListener('touchend', (e) => { for (const t of e.changedTouches) if (t.identifier === stickId) stickEnd(); });
	stick.addEventListener('touchcancel', stickEnd);

	// Look area: drag = camera (grabbed) or pointer (menus); tap = click
	let lookId = null, last = null, startT = 0, moved = 0;
	look.addEventListener('touchstart', (e) => {
		e.preventDefault();
		const t = e.changedTouches[0];
		lookId = t.identifier; last = { x: t.clientX, y: t.clientY }; startT = performance.now(); moved = 0;
		if (!grabbed) moveCursorTo(t.clientX, t.clientY);
	}, { passive: false });
	look.addEventListener('touchmove', (e) => {
		e.preventDefault();
		for (const t of e.changedTouches) {
			if (t.identifier !== lookId) continue;
			const dx = t.clientX - last.x, dy = t.clientY - last.y;
			last = { x: t.clientX, y: t.clientY };
			moved += Math.abs(dx) + Math.abs(dy);
			if (grabbed) { const s = getSensitivity(); moveCursorBy(dx * s, dy * s); }
			else moveCursorTo(t.clientX, t.clientY);
		}
	}, { passive: false });
	look.addEventListener('touchend', (e) => {
		for (const t of e.changedTouches) {
			if (t.identifier !== lookId) continue;
			lookId = null;
			if (moved < 12 && performance.now() - startT < 300) { // tap = left click
				mouseButton(0, true);
				setTimeout(() => mouseButton(0, false), 60);
			}
		}
	});

	// Buttons
	for (const btn of root.querySelectorAll('.tbtns button')) {
		const { key, mouse, wheel: w, toggle, tap } = btn.dataset;
		let on = false;
		const press = (down) => {
			btn.classList.toggle('down', down);
			if (key) sendKey(key, down);
			if (mouse !== undefined) mouseButton(Number(mouse), down);
		};
		btn.addEventListener('touchstart', (e) => {
			e.preventDefault();
			if (w) return wheel(Number(w));
			if (toggle) { on = !on; return press(on); }
			press(true);
			if (tap) setTimeout(() => press(false), 70);
		}, { passive: false });
		btn.addEventListener('touchend', (e) => { e.preventDefault(); if (!toggle && !tap && !w) press(false); }, { passive: false });
	}
	log('Touch controls on (experimental).');
}
