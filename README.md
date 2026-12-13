# mc-wasm: the real Minecraft Java client in a browser

**Launcher features:** Mojang's live version list (releases, snapshots, old alpha/beta) with a support badge per version · one-tap **Install & Play** that downloads from Mojang's official servers (SHA-1 verified, only for accounts with a verified Java Edition license) · Microsoft sign-in with a saved session and token refresh (Keychain on iOS) · Azure client ID settable in Settings, no rebuild · import an existing `.minecraft` instead · full-screen game view with **experimental touch controls** (stick = WASD, drag = look, buttons for jump/hit/use/sneak/inventory/hotbar; full-screen tap-to-click in menus) · console that captures Java output.

mc-wasm is a launcher page that runs the **unmodified** `client.jar` from your own `.minecraft` folder inside **CheerpJ 5.0**, a WebAssembly JVM. It doesn't decompile, recompile, patch or redistribute the game, and it isn't a voxel clone. The game code that runs is Mojang's own bytecode, the same code the official launcher runs.

> Status (2026-12-12): the launcher logic, file import, local server and auth proxy are built and unit/UI-tested. **The game itself has not been launched by this project yet.** The build environment could not reach the CheerpJ CDN or Mojang's servers. The runtime path it uses (CheerpJ 5.0 + LWJGL 2.9.3 Wasm + gl4es) is the one Leaning Technologies' Browsercraft uses to run unmodified 1.2.5 publicly. Step 1 of "Run it" below is the real test.

---

## 1. Feasibility assessment

### Verdict

| Minecraft versions | What it needs | Status |
|---|---|---|
| **Classic-era to 1.5.2** (LWJGL 2, OpenGL 1.x/2.x, Java 8) | CheerpJ + LWJGL 2 Wasm + gl4es | **Feasible today.** 1.2.5 runs unmodified in Browsercraft. This launcher's default target. |
| **1.6 – 1.12.2** (LWJGL 2, launchwrapper/netty/authlib, Java 8) | Same stack + more libraries | **Probably feasible, untested.** Bytecode should run. Some libraries have natives (jinput, twitch, OSHI/JNA) that must fail gracefully. No sound. |
| **1.13 – 1.16.5** (LWJGL 3, GLFW, OpenAL, OpenGL 2.1-ish) | Wasm builds of LWJGL 3 core + GLFW (X11 backend) + jemalloc/stb + OpenAL | **Research project.** None of these natives exist for CheerpJ yet. They would need to be built with the Cheerp toolchain, like Leaning built LWJGL 2. |
| **1.17 – current** (OpenGL 3.2 core, Java 17/21) | All of the above + a GL 3.2-core → WebGL2 layer | **Hard.** Java 21 now runs on CheerpJ 5, so the bytecode is no longer the blocker. Rendering and performance are. WebGL2 ≈ GLES 3.0 is close to what MC needs, but a translation layer (GLSL 150 → GLSL ES 300, buffer mapping, etc.) has to be written. Expect low FPS: modern MC is heavy even on a native JIT. |

**Bottom line:** running the real game in a browser via WASM is not hypothetical. It works today for LWJGL 2 / OpenGL 2 era clients. Modern versions are blocked by native libraries and rendering, not by the JVM.

### Approaches compared

| Approach | Runs real Mojang code? | Legal position | Verdict |
|---|---|---|---|
| **CheerpJ** (WASM JVM running unmodified .jar, JNI natives as Wasm) | Yes, byte-for-byte | Clean if the user supplies the jar. Nothing is hosted or redistributed. CheerpJ Community licence covers personal and hobby use. | **Chosen** |
| TeaVM AOT (Java bytecode → JS/WASM-GC), i.e. Eaglercraft | Decompiled, patched and recompiled MC source | Redistributes a derivative of Mojang's code. Mojang has filed repeated DMCA takedowns since 2023. | Rejected |
| GraalVM Web Image / JWebAssembly / Bytecoder | Would need closed-world AOT of the game + rewrites of LWJGL | Same derivative problem; reflection-heavy code breaks closed-world compilation | Rejected |
| x86 emulation (CheerpX/WebVM, v86) running real OpenJDK + Mesa llvmpipe | Yes | Clean | Works in principle, but software rendering inside an emulator would be far below playable |
| WASI | n/a | n/a | WASI has no graphics, input or windowing. It can't host a game client in a browser. |

### Legal guardrails this project keeps

- **No Minecraft files are hosted, bundled or downloaded by this project.** The user picks their own `.minecraft` folder, which the official launcher populated after a licensed sign-in. Files are read locally into the browser's own storage.
- **No modification.** The jar is loaded as-is. LWJGL's *open-source* Java jars and Wasm builds of its JNI layer and gl4es replace the desktop native libraries, the same way a Linux install swaps `.dll`s for `.so`s.
- **No auth bypass.** Microsoft sign-in (below) does the full MSA → Xbox Live → XSTS → Minecraft services flow and checks the `mcstore` entitlement. If the check fails, the account isn't used. Offline singleplayer mirrors the official launcher's offline mode. It requires an explicit ownership acknowledgement and can't join servers that verify accounts. Remove that option if you want sign-in to be mandatory.
- Mojang's EULA forbids distributing the game. Keep the game files out of any repo or deployment.
- CheerpJ Community licence: free for personal, educational and hobby use, loaded from the CheerpJ CDN. Public or commercial deployment needs a licence from Leaning Technologies.

### Authentication: the hard constraint

The Xbox Live endpoints send **no CORS headers**, so a page can't call them. Options:
1. **Local proxy (implemented):** `server.mjs` runs the token exchange on your own machine (127.0.0.1). Tokens never touch a third party.
2. A hosted CORS proxy. This is not recommended: whoever runs it can log every user's Minecraft token.

The exchange also needs an **Azure app registration** (public client, personal accounts) that **Mojang has approved for the Minecraft API**. Unapproved apps get `403` from `login_with_xbox`. Apply at https://aka.ms/mce-reviewappid. Until approval, only offline singleplayer works.

Old clients (≤1.5.2) used Mojang's legacy session servers, which are gone. Online-mode multiplayer is impossible for them even with valid auth; singleplayer is unaffected.

---

## 1b. Second engine: EaglercraftX 1.8 (your own build)

The launcher can also play **EaglercraftX 1.8**, which is Minecraft 1.8.8 compiled to JavaScript/WASM with TeaVM. It is much faster than the CheerpJ engine and has built-in touch controls. It is not the unmodified client, though: it is Mojang's 1.8.8 code, decompiled, patched and recompiled. The official EaglercraftX source holds only patch files and build tools; the playable `.html` builds that circulate contain Mojang's code and get DMCA'd.

So mc-wasm **never downloads, bundles or hosts an Eaglercraft client**. You make the build yourself, once, from your own files:

1. Install and run release 1.8.8 in the official launcher.
2. On a PC with Java 17, get the official EaglercraftX 1.8 **source** and run its client build script with your `versions/1.8.8/1.8.8.jar` (it also needs MCP 9.18).
3. Run its offline-download script to get `EaglercraftX_1.8_Offline_en_US.html`.
4. In the launcher, open Settings, choose **EaglercraftX 1.8 build**, then **Import build**. On iOS the file is copied into the app's storage (`Documents/eaglercraft/`).

Playing it goes through the same ownership gate as the Java engine (verified Microsoft account, or the offline acknowledgement). Keep the build to yourself and don't commit it to this repo. Multiplayer on Eagler servers that don't link to a Microsoft account skips Mojang authentication.

## 2. Architecture

```
 index.html / js/main.js            (launcher UI)
   │  pick .minecraft  ─────────────── js/sources.js   File System Access API / webkitdirectory (read-only)
   │  versions/<id>/<id>.json ──────── js/version.js   Mojang version-JSON resolver: rules, inheritsFrom,
   │                                                   classpath, argument templating, support tier
   │  sign in (optional) ───────────── js/auth.js ──► server.mjs /auth/*  (MSA device code → XBL → XSTS → MC + entitlement)
   ▼
 CheerpJ 5.0 (WebAssembly JVM, OpenJDK 8 runtime)
   ├─ /files/cp_*.jar      your jars, copied once into IndexedDB (persist between visits)   js/vfs.js
   ├─ /str/assets/...      asset index + objects (in memory; sounds skipped)
   ├─ /files/mc, /files/mchome   game dir: worlds, options.txt (persistent)
   ├─ /app/lwjgl/*.jar     LWJGL 2.9.3 (open source, replaces the version's own LWJGL)
   ├─ liblwjgl.so (Wasm)   LWJGL JNI layer  ──► CheerpJ X11 server ──► <div id=display>
   └─ libgl4es.so (Wasm)   OpenGL 1.x/2.x  ──► GLES2 ──► WebGL
```

Input: LWJGL's X11 keyboard/mouse events come from CheerpJ's X11 emulation. Mouse grab maps to Pointer Lock.
Audio: **none yet.** No OpenAL for CheerpJ exists. The game's sound system fails to start and the game continues silently.
Storage: worlds are saved to IndexedDB under `/files/` and survive reloads.

---

## 3. Run it

Requirements: Node 18+, Chrome/Edge (best; Firefox works with the folder-upload fallback), a Minecraft: Java Edition account, and the target version installed by the official launcher.

```bash
npm run setup      # fetches LWJGL 2.9.3 jars + Wasm libs (open source, sha1-checked). No Minecraft files.
npm start          # http://localhost:8080
npm test           # resolver unit tests
```

1. **Proof of concept:** in the official launcher, create an installation for **release 1.2.5** (enable "Historical versions" in settings) and play it once. Then in mc-wasm choose your `.minecraft`, pick `1.2.5`, sign in or tick the offline acknowledgement, and Launch. Success = the Mojang title screen rendering in the page, then creating a world.
2. Then try 1.5.2, 1.6.4, 1.7.10, 1.8.9, 1.12.2 in that order. Open DevTools: Java stack traces land in the console. Each failure says exactly which class or native is missing.

Enable sign-in:
```bash
MS_CLIENT_ID=<your approved Azure app id> npm start      # PowerShell: $env:MS_CLIENT_ID="..."; npm start
```

---

## 3b. iOS app (unsigned .ipa)

`ios/` wraps the same launcher in a native SwiftUI app, so no PC server is needed:

| Piece | File |
|---|---|
| Full-screen `WKWebView`. WebAssembly runs in WebKit's own process, so **no JIT workaround** is needed when sideloaded | `ios/MCWasm/WebViewController.swift` |
| HTTP server on `127.0.0.1:47801` (Network.framework, Range support) serving the bundled launcher and your folder | `ios/MCWasm/LocalServer.swift` |
| Files-app folder picker with a security-scoped bookmark, so the folder is remembered | `WebViewController.swift` |
| Microsoft → Xbox → Minecraft sign-in in Swift (native code has no CORS limits) | `ios/MCWasm/MinecraftAuth.swift` |
| Project spec (XcodeGen) | `ios/project.yml` |

**Build the .ipa without a Mac:** push this folder to a GitHub repo, open **Actions → Build unsigned IPA → Run workflow**, and download `mc-wasm-unsigned-ipa` from the finished run. Optionally paste a Mojang-approved Azure app ID into the run form to enable sign-in.
**On a Mac:** `./scripts/build-ipa.sh` → `mc-wasm-unsigned.ipa`.

Install: sign and sideload it with AltStore, Sideloadly or similar. A free Apple ID signature lasts 7 days.
Use: copy `.minecraft` from your PC to the device (Files → On My iPhone → mc-wasm, or iCloud Drive with "Keep Downloaded"). In the app, tap *Choose folder…* and pick it.
Debug: on a Mac, Safari → Develop → *your device* → mc-wasm gives the full console.

Limits on phones: no on-screen controls yet. Use a Bluetooth keyboard and mouse, or an iPad with a Magic Keyboard. WebKit may kill the page if memory runs out; the app then reloads the launcher. The CheerpJ runtime loads from its CDN, so the first launch needs internet.

---

## 4. What was verified, and what wasn't

| Item | Status |
|---|---|
| Version-JSON resolver (rules, natives filtering, LWJGL swap, inheritsFrom, arg templating, tiers) | 6 unit tests pass |
| Launcher UI flow with a fake `.minecraft` (folder → versions → tier → ownership gate → launch handoff) | Driven in headless Chrome, no page errors |
| `setup.mjs` downloads + sha1 checks | Ran, all 4 files verified |
| Static server Range requests (CheerpJ reads `/app/` in byte ranges), path traversal | Checked with curl |
| Launcher UI on a phone viewport (portrait + landscape): version browser + tiers, install gate → sign-in, offline gate, launch pipeline → exact CheerpJ init/classpath/args, touch input reaching the display as key/pointer/mouse events | Headless Chrome with a CheerpJ stub + mock Mojang list, no page errors |
| Installer (version JSON, client, libraries, assets, sha1 failure → nothing marked installed) | Unit tests against a mock Mojang server shaped like the real 1.2.5 / 1.8.9 metadata |
| iOS web-side contract (native folder picker message, `/user/`, `/user-list/` routes) | Driven in headless Chrome against a mock of the Swift routes, no page errors |
| **iOS Swift code / .ipa** | **Not compiled here** (no macOS/Xcode in the build sandbox). The GitHub workflow is the first compile. Reviewed by hand. |
| **CheerpJ boot + real game launch** | **Not run here** (CheerpJ CDN and Mojang blocked from the build sandbox) |
| Microsoft/Xbox/Minecraft auth proxy | Written to the documented flow; **not run** against live endpoints |
| Assets in `/str/` being visible to `java.io.File` lookups (1.6+) | Unverified; fallback is writing them through Java into `/files/` |

---

## 5. Roadmap

1. **M1: 1.2.5 boots** from user files (this build). Measure FPS and fix any loader issues.
2. **M2: LWJGL 2 releases 1.6–1.12.2.** Make missing natives fail soft (jinput, twitch, OSHI/JNA). Map `java.io.File` asset paths. Swap LWJGL 2.9.4-nightly for 2.9.3.
3. **M3: Audio.** Compile OpenAL Soft to Wasm with a WebAudio backend using Leaning's Cheerp toolchain. Map it via `libraries: { 'libopenal.so': … }` the same way gl4es is mapped.
4. **M4: LWJGL 3 natives** (core, GLFW-X11, stb, jemalloc → or `Configuration.MEMORY_ALLOCATOR=system`). This unlocks 1.13–1.16 through gl4es.
5. **M5: OpenGL 3.2 core on WebGL2** for 1.17+. Use CheerpJ's Java 21 runtime for 1.20.5+. Profile CheerpJ's JIT on chunk meshing and worldgen. WebGPU only helps if a GL→WebGPU layer is written; WebGL2 is the shorter path.
6. Multiplayer: CheerpJ's networking is virtualised over Tailscale, so raw TCP to a server is possible in principle, but needs Microsoft sign-in and a modern version.

## Credits / licences
- CheerpJ © Leaning Technologies (Community licence). LWJGL 2 (BSD-3). gl4es (MIT). Wasm builds from `leaningtech/cheerpj-wasm-libs`.
- Approach proven by `leaningtech/browsercraft` (Apache-2.0).
- Not an official Minecraft product. Not approved by or associated with Mojang or Microsoft.
