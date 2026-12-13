// Resolves a Mojang version JSON (the files under .minecraft/versions/<id>/<id>.json)
// into a launch plan for CheerpJ. Pure logic: no DOM, no CheerpJ, runs in Node for tests.
//
// The plan never contains game data. It only says which of the user's own files to load
// and where they go in the CheerpJ virtual file system.

export const LWJGL2_JARS = ['/app/lwjgl/lwjgl-2.9.3.jar', '/app/lwjgl/lwjgl_util-2.9.3.jar'];

// CheerpJ emulates Linux, so library rules are evaluated as Linux x86.
const HOST_OS = { name: 'linux', arch: 'x86' };

export function parseMavenName(name) {
	const [group, artifact, version, classifier] = name.split(':');
	if (!group || !artifact || !version) throw new Error(`Bad library name: ${name}`);
	const file = `${artifact}-${version}${classifier ? '-' + classifier : ''}.jar`;
	return { group, artifact, version, classifier: classifier || null, path: `${group.replace(/\./g, '/')}/${artifact}/${version}/${file}`, file };
}

export function rulesAllow(rules, features = {}) {
	if (!rules || rules.length === 0) return true;
	let allowed = false;
	for (const rule of rules) {
		let matches = true;
		if (rule.os) {
			if (rule.os.name && rule.os.name !== HOST_OS.name) matches = false;
			if (rule.os.arch && rule.os.arch !== HOST_OS.arch) matches = false;
		}
		if (rule.features) {
			for (const [k, v] of Object.entries(rule.features)) {
				if (Boolean(features[k]) !== v) matches = false;
			}
		}
		if (matches) allowed = rule.action === 'allow';
	}
	return allowed;
}

// inheritsFrom: child libraries/arguments first, other fields overridden by the child.
export function mergeInherited(child, parent) {
	const merged = { ...parent, ...child };
	merged.libraries = [...(child.libraries || []), ...(parent.libraries || [])];
	if (child.arguments || parent.arguments) {
		merged.arguments = {
			game: [...(parent.arguments?.game || []), ...(child.arguments?.game || [])],
			jvm: [...(parent.arguments?.jvm || []), ...(child.arguments?.jvm || [])]
		};
	}
	merged.jar = child.jar || parent.jar || parent.id;
	delete merged.inheritsFrom;
	return merged;
}

// loadJson(id) -> parsed JSON of versions/<id>/<id>.json
export async function loadVersion(id, loadJson) {
	let json = await loadJson(id);
	const seen = new Set([id]);
	while (json.inheritsFrom) {
		if (seen.has(json.inheritsFrom)) throw new Error(`inheritsFrom loop at ${json.inheritsFrom}`);
		seen.add(json.inheritsFrom);
		json = mergeInherited(json, await loadJson(json.inheritsFrom));
	}
	return json;
}

function flattenArgs(list, features) {
	const out = [];
	for (const a of list || []) {
		if (typeof a === 'string') out.push(a);
		else if (rulesAllow(a.rules, features)) out.push(...(Array.isArray(a.value) ? a.value : [a.value]));
	}
	return out;
}

export function substitute(args, vars) {
	return args.map((a) => a.replace(/\$\{([a-zA-Z_]+)\}/g, (m, k) => (k in vars ? String(vars[k]) : m)));
}

export function cheerpjJavaVersion(major) {
	if (major <= 8) return 8;
	if (major <= 11) return 11;
	if (major <= 17) return 17;
	return 21;
}

// Supported tiers, from what the CheerpJ 5.0 native libraries can do today:
//  - 'supported':    LWJGL 2 + OpenGL 1.x/2.x (gl4es) -> proven by Browsercraft on 1.2.5
//  - 'experimental': LWJGL 2 on newer releases (1.6 - 1.12.2): bytecode should run, more libraries, untested
//  - 'unsupported':  LWJGL 3 (1.13+): no Wasm builds of LWJGL 3, GLFW or OpenAL exist; 1.17+ also needs OpenGL 3.2 core
export function buildPlan(version, opts = {}) {
	const {
		username = 'Player',
		uuid = '00000000-0000-0000-0000-000000000000',
		accessToken = '-',
		userType = 'legacy',
		gameDir = '/files/mc',
		assetsRoot = '/str/assets',
		features = {}
	} = opts;

	const warnings = [];
	const libs = [];
	let lwjgl = null;

	for (const lib of version.libraries || []) {
		if (!rulesAllow(lib.rules, features)) continue;
		const m = parseMavenName(lib.name);
		if (lib.name.startsWith('org.lwjgl.lwjgl:')) { lwjgl = 2; continue; } // replaced by our LWJGL 2.9.3 + Wasm natives
		if (lib.name.startsWith('org.lwjgl:')) lwjgl = 3;
		if (m.classifier && m.classifier.startsWith('natives-')) continue; // 1.19+ style native jars
		// Old style: a library with only native classifiers (lwjgl-platform, jinput-platform, twitch-platform)
		if (lib.natives && !(lib.downloads && lib.downloads.artifact)) continue;
		const path = lib.downloads?.artifact?.path || m.path;
		libs.push({ source: `libraries/${path}`, target: `/files/cp_${m.file}`, size: lib.downloads?.artifact?.size ?? null });
	}

	const jarId = version.jar || version.id;
	const clientJar = { source: `versions/${jarId}/${jarId}.jar`, target: `/files/cp_minecraft-${jarId}.jar`, size: version.downloads?.client?.size ?? null };

	const javaMajor = version.javaVersion?.majorVersion ?? 8;
	const legacyDirect = opts.legacyDirect ?? version.assets === 'pre-1.6';

	let tier;
	if (lwjgl === 3) {
		tier = 'unsupported';
		warnings.push('This version uses LWJGL 3. CheerpJ has no Wasm build of LWJGL 3, GLFW or OpenAL yet, so it will stop with UnsatisfiedLinkError before a window opens.');
		if (javaMajor >= 17) warnings.push('Minecraft 1.17+ also needs an OpenGL 3.2 core context; gl4es only provides OpenGL 1.x/2.x on top of WebGL.');
	} else if (legacyDirect) {
		tier = 'supported';
	} else {
		tier = 'experimental';
		warnings.push('LWJGL 2 release newer than the proven 1.2.5 path: expect missing libraries or natives (no audio, no OpenAL).');
	}
	if (javaMajor > 21) warnings.push(`Requires Java ${javaMajor}; CheerpJ 5.0 has Java 25 only in preview. Using 21.`);

	const vars = {
		auth_player_name: username,
		version_name: version.id,
		game_directory: gameDir,
		assets_root: assetsRoot,
		game_assets: opts.virtualAssetsDir || assetsRoot,
		assets_index_name: version.assetIndex?.id || version.assets || 'legacy',
		auth_uuid: uuid.replace(/-/g, ''),
		auth_access_token: accessToken,
		auth_session: accessToken === '-' ? '-' : `token:${accessToken}:${uuid.replace(/-/g, '')}`,
		auth_xuid: '0',
		clientid: '0',
		user_type: userType,
		version_type: version.type || 'release',
		user_properties: '{}',
		resolution_width: 854,
		resolution_height: 480
	};

	let mainClass, gameArgs;
	const javaProperties = ['java.library.path=/app/lwjgl/libraries/'];
	if (legacyDirect) {
		// Same entry point Browsercraft uses: the applet-era main, no launchwrapper.
		mainClass = 'net.minecraft.client.Minecraft';
		gameArgs = [username, vars.auth_session];
		javaProperties.push('user.home=/files/mchome'); // old clients store worlds in ~/.minecraft
	} else {
		mainClass = version.mainClass;
		const raw = version.arguments ? flattenArgs(version.arguments.game, features) : (version.minecraftArguments || '').split(/\s+/).filter(Boolean);
		gameArgs = substitute(raw, vars);
		if (version.arguments?.jvm) {
			for (const a of substitute(flattenArgs(version.arguments.jvm, features), { ...vars, natives_directory: '/app/lwjgl/libraries', launcher_name: 'mc-wasm', launcher_version: '0.1', classpath: '' })) {
				const m = /^-D([^=]+)=(.*)$/.exec(a);
				if (m && m[1] !== 'java.library.path' && !m[1].startsWith('jna.') && !m[1].startsWith('org.lwjgl')) javaProperties.push(`${m[1]}=${m[2]}`);
			}
		}
	}

	const classpath = [...(lwjgl === 3 ? [] : LWJGL2_JARS), ...libs.map((l) => l.target), clientJar.target];

	return {
		id: version.id,
		javaMajor,
		cheerpjVersion: lwjgl === 3 ? cheerpjJavaVersion(javaMajor) : 8, // the LWJGL 2 Wasm natives target the Java 8 runtime
		lwjgl,
		tier,
		warnings,
		mainClass,
		gameArgs,
		javaProperties,
		copies: [...libs, clientJar],
		classpath: classpath.join(':'),
		assetIndex: version.assetIndex?.id || null,
		legacyDirect
	};
}
