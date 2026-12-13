// node --test test/
// Fixtures mirror the shape of Mojang's version JSONs (trimmed); no game data.
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildPlan, loadVersion, rulesAllow, parseMavenName } from '../js/version.js';

const v125 = {
	id: '1.2.5', type: 'release', assets: 'pre-1.6', mainClass: 'net.minecraft.launchwrapper.Launch',
	minecraftArguments: '${auth_player_name} ${auth_session} --gameDir ${game_directory} --assetsDir ${game_assets} --tweakClass net.minecraft.launchwrapper.AlphaVanillaTweaker',
	javaVersion: { majorVersion: 8 },
	libraries: [
		{ name: 'net.minecraft:launchwrapper:1.5' },
		{ name: 'net.java.jinput:jinput:2.0.5' },
		{ name: 'org.lwjgl.lwjgl:lwjgl:2.9.0', rules: [{ action: 'allow' }, { action: 'disallow', os: { name: 'osx' } }] },
		{ name: 'org.lwjgl.lwjgl:lwjgl-platform:2.9.0', natives: { linux: 'natives-linux' }, downloads: { classifiers: {} } },
		{ name: 'net.java.jinput:jinput-platform:2.0.5', natives: { linux: 'natives-linux' }, downloads: { classifiers: {} } }
	]
};

const v189 = {
	id: '1.8.9', type: 'release', assets: '1.8', assetIndex: { id: '1.8' }, mainClass: 'net.minecraft.client.main.Main',
	minecraftArguments: '--username ${auth_player_name} --version ${version_name} --gameDir ${game_directory} --assetsDir ${assets_root} --assetIndex ${assets_index_name} --uuid ${auth_uuid} --accessToken ${auth_access_token} --userProperties ${user_properties} --userType ${user_type}',
	javaVersion: { majorVersion: 8 },
	libraries: [
		{ name: 'io.netty:netty-all:4.0.23.Final', downloads: { artifact: { path: 'io/netty/netty-all/4.0.23.Final/netty-all-4.0.23.Final.jar', size: 1 } } },
		{ name: 'tv.twitch:twitch:6.5' },
		{ name: 'tv.twitch:twitch-platform:6.5', natives: { linux: 'natives-linux' }, rules: [{ action: 'allow' }, { action: 'disallow', os: { name: 'linux' } }] },
		{ name: 'org.lwjgl.lwjgl:lwjgl:2.9.4-nightly-20150209' },
		{ name: 'org.lwjgl.lwjgl:lwjgl_util:2.9.4-nightly-20150209' },
		{ name: 'ca.weblite:java-objc-bridge:1.0.0', rules: [{ action: 'allow', os: { name: 'osx' } }] }
	]
};

const v1201 = {
	id: '1.20.1', type: 'release', assetIndex: { id: '5' }, mainClass: 'net.minecraft.client.main.Main',
	javaVersion: { majorVersion: 17 },
	arguments: {
		game: ['--username', '${auth_player_name}', '--accessToken', '${auth_access_token}', { rules: [{ action: 'allow', features: { is_demo_user: true } }], value: '--demo' }],
		jvm: [{ rules: [{ action: 'allow', os: { name: 'osx' } }], value: ['-XstartOnFirstThread'] }, '-Djava.library.path=${natives_directory}', '-Dminecraft.launcher.brand=${launcher_name}', '-cp', '${classpath}']
	},
	libraries: [
		{ name: 'org.lwjgl:lwjgl:3.3.1' },
		{ name: 'org.lwjgl:lwjgl:3.3.1:natives-linux', rules: [{ action: 'allow', os: { name: 'linux' } }] },
		{ name: 'com.mojang:authlib:4.0.43' }
	]
};

test('maven names', () => {
	assert.equal(parseMavenName('org.lwjgl:lwjgl:3.3.1:natives-linux').path, 'org/lwjgl/lwjgl/3.3.1/lwjgl-3.3.1-natives-linux.jar');
});

test('rules', () => {
	assert.equal(rulesAllow([{ action: 'allow', os: { name: 'osx' } }]), false);
	assert.equal(rulesAllow([{ action: 'allow' }, { action: 'disallow', os: { name: 'linux' } }]), false);
	assert.equal(rulesAllow([{ action: 'allow', features: { is_demo_user: true } }]), false);
});

test('1.2.5 -> supported, applet-era entry point, LWJGL replaced', () => {
	const p = buildPlan(v125, { username: 'Eddie' });
	assert.equal(p.tier, 'supported');
	assert.equal(p.mainClass, 'net.minecraft.client.Minecraft');
	assert.deepEqual(p.gameArgs, ['Eddie', '-']);
	assert.equal(p.cheerpjVersion, 8);
	assert.ok(p.classpath.startsWith('/app/lwjgl/lwjgl-2.9.3.jar:/app/lwjgl/lwjgl_util-2.9.3.jar:'));
	assert.ok(p.classpath.endsWith('/files/cp_minecraft-1.2.5.jar'));
	assert.ok(!p.classpath.includes('2.9.0'));
	assert.ok(!p.copies.some((c) => c.source.includes('platform')));
	assert.ok(p.javaProperties.includes('user.home=/files/mchome'));
});

test('1.8.9 -> experimental, launcher args substituted', () => {
	const p = buildPlan(v189, { username: 'Eddie', uuid: '12345678-1234-1234-1234-123456789abc', accessToken: 'tok' });
	assert.equal(p.tier, 'experimental');
	assert.equal(p.mainClass, 'net.minecraft.client.main.Main');
	assert.deepEqual(p.gameArgs.slice(0, 6), ['--username', 'Eddie', '--version', '1.8.9', '--gameDir', '/files/mc']);
	assert.ok(p.gameArgs.includes('12345678123412341234123456789abc'));
	assert.ok(!p.classpath.includes('2.9.4'));
	assert.ok(!p.classpath.includes('objc'));
	assert.ok(p.classpath.includes('/files/cp_netty-all-4.0.23.Final.jar'));
	assert.ok(p.classpath.includes('/files/cp_twitch-6.5.jar'));
	assert.ok(!p.classpath.includes('twitch-platform'));
});

test('1.20.1 -> unsupported (LWJGL 3), args from rules, jvm -D filtered', () => {
	const p = buildPlan(v1201, { username: 'Eddie' });
	assert.equal(p.tier, 'unsupported');
	assert.equal(p.cheerpjVersion, 17);
	assert.deepEqual(p.gameArgs, ['--username', 'Eddie', '--accessToken', '-']);
	assert.ok(p.javaProperties.includes('minecraft.launcher.brand=mc-wasm'));
	assert.deepEqual(p.javaProperties.filter((x) => x.startsWith('java.library.path')), ['java.library.path=/app/lwjgl/libraries/']);
	assert.ok(!p.classpath.includes('natives'));
	assert.ok(!p.classpath.includes('/app/lwjgl/'));
});

test('inheritsFrom (Fabric/OptiFine-style profile) merges onto the vanilla JSON', async () => {
	const child = { id: 'fabric-1.8.9', inheritsFrom: '1.8.9', mainClass: 'net.fabricmc.loader.impl.launch.knot.KnotClient', libraries: [{ name: 'net.fabricmc:fabric-loader:0.15.0' }] };
	const all = { '1.8.9': v189, 'fabric-1.8.9': child };
	const v = await loadVersion('fabric-1.8.9', async (id) => all[id]);
	const p = buildPlan(v);
	assert.equal(p.mainClass, 'net.fabricmc.loader.impl.launch.knot.KnotClient');
	assert.ok(p.classpath.endsWith('/files/cp_minecraft-1.8.9.jar'));
	assert.ok(p.classpath.indexOf('fabric-loader') < p.classpath.indexOf('netty'));
});

test('manifest-only support tiers', async () => {
	const { tierFor } = await import('../js/api.js');
	const t = (id, type, releaseTime) => tierFor({ id, type, releaseTime });
	assert.equal(t('1.2.5', 'release', '2012-03-29T22:00:00+00:00'), 'best');
	assert.equal(t('1.5.2', 'release', '2013-04-25T15:45:00+00:00'), 'best'); // released after the first 1.6 snapshot
	assert.equal(t('1.6.4', 'release', '2013-09-19T15:52:37+00:00'), 'try');
	assert.equal(t('1.12.2', 'release', '2017-09-18T08:39:46+00:00'), 'try');
	assert.equal(t('1.13', 'release', '2018-07-18T15:11:46+00:00'), 'no');
	assert.equal(t('26.4', 'release', '2026-11-18T10:00:00+00:00'), 'no');
	assert.equal(t('13w16a', 'snapshot', '2013-04-18T00:00:00+00:00'), 'try');
	assert.equal(t('17w43a', 'snapshot', '2017-10-25T14:36:51+00:00'), 'no');
	assert.equal(t('b1.7.3', 'old_beta', '2011-07-07T22:00:00+00:00'), 'best');
});
