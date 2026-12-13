// CheerpJ maps System.loadLibrary("lwjgl") to this module and loads the Wasm in `wasmModule`.
// The URL must be absolute on the web server: CheerpJ imports this file from a blob: URL.
var r = await fetch('/lwjgl/libraries/liblwjgl.so');
var buf = await r.arrayBuffer();
export default {
	wasmModule: buf
};
