import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

const root = process.env.RENOVATE_PACKAGE_ROOT;
assert.ok(root, 'Set RENOVATE_PACKAGE_ROOT to the installed Renovate package directory');
const fromRenovate = (path) => import(pathToFileURL(join(root, 'dist', path)).href);
const { init: initLogger } = await fromRenovate('logger/index.js');
await initLogger();
const { mergeChildConfig } = await fromRenovate('config/utils.js');
const { applyPackageRules } = await fromRenovate('util/package-rules/index.js');
const { resolveConfigPresets } = await fromRenovate('config/presets/index.js');

const preset = async (name) =>
	JSON.parse(await readFile(new URL(`../../configs/renovate/${name}.json`, import.meta.url), 'utf8'));

async function combine(...names) {
	return (await Promise.all(names.map(preset))).reduce(mergeChildConfig, {});
}

// Seed only the hosted files so Renovate can resolve the full preset graph offline.
const { init, set } = await fromRenovate('util/cache/memory/index.js');
const { buildCacheKey } = await fromRenovate('util/cache/package/key.js');
init();
const prefix = 'github>kjanat/kjanat//configs/renovate/';
const directory = new URL('../../configs/renovate/', import.meta.url);
for (const file of await readdir(directory)) {
	if (!file.endsWith('.json')) continue;
	const name = file.slice(0, -5);
	const config = await preset(name);
	set(buildCacheKey('preset', prefix + name + '#test-ref'), config);
	set(buildCacheKey('preset', 'local>kjanat/kjanat//configs/renovate/' + name), config);
}
const hostedNice = prefix + 'nice#test-ref';
const beepboop = 'github>kjanat/beepboop:actions';
// Beepboop actions.json, Git blob 09b3ff65640476c677f790131d235ab4671df888.
set(buildCacheKey('preset', beepboop), {
	packageRules: [
		{
			matchManagers: ['github-actions'],
			matchDepTypes: ['action'],
			matchPackageNames: ['kjanat/beepboop'],
			pinDigests: false,
			enabled: false,
		},
	],
});
const { config: nice, visitedPresets } = await resolveConfigPresets({ extends: [hostedNice] });
const lookup = (config, packageName, overrides = {}) =>
	applyPackageRules({
		...config,
		manager: 'npm',
		datasource: 'npm',
		depType: 'devDependencies',
		depName: packageName,
		packageName,
		updateType: 'patch',
		...overrides,
	});

test('extractors compose with the base without adding schedule or automerge policies', async () => {
	const config = await combine('base', 'actions-anchors', 'mise-annotations', 'dprint-plugins');
	assert.ok(config.customManagers.length >= 5);
	assert.equal(config.automerge, undefined);
	assert.equal(config.schedule, undefined);
	assert.notEqual(config['github-actions']?.enabled, false);
	assert.ok(config.gitIgnoredAuthors.includes('114827586+autofix-ci[bot]@users.noreply.github.com'));
});

test('release assets opt out of routine automerge without changing unrelated dependencies', async () => {
	const config = await combine('base', 'automerge', 'release-assets');
	const lookup = (datasource) =>
		applyPackageRules({
			...config,
			manager: 'custom.regex',
			datasource,
			depName: 'kjanat/envctl',
			packageName: 'kjanat/envctl',
			updateType: 'patch',
		});
	assert.equal((await lookup('github-release-attachments')).automerge, false);
	const base = await combine('base', 'automerge');
	assert.equal(
		(await lookup('github-releases')).automerge,
		(
			await applyPackageRules({
				...base,
				manager: 'custom.regex',
				datasource: 'github-releases',
				depName: 'kjanat/envctl',
				packageName: 'kjanat/envctl',
				updateType: 'patch',
			})
		).automerge,
	);
});

test('Effect ownership overrides the dev batch without affecting unrelated tools', async () => {
	const config = await combine('base', 'weekly-devdeps', 'effect-tsgo');
	const lookup = (depName) =>
		applyPackageRules({
			...config,
			manager: 'bun',
			datasource: 'npm',
			depType: 'devDependencies',
			depName,
			packageName: depName,
			updateType: 'patch',
		});
	const unrelated = await lookup('eslint-plugin-react');
	assert.equal(unrelated.groupSlug, 'weekly-dev-dependencies');
	assert.ok(unrelated.addLabels.includes('dependencies'));
	for (const depName of ['typescript', 'oxlint', 'oxlint-tsgolint']) {
		assert.equal((await lookup(depName)).enabled, false);
	}
	assert.notEqual((await lookup('@effect/tsgo')).enabled, false);
});

test('Effect ownership follows the target package of a Bun catalog alias', async () => {
	const config = await combine('effect-tsgo');
	const alias = {
		manager: 'bun',
		depType: 'bun.catalog.tools',
		depName: 'tsc',
		packageName: 'typescript',
	};
	assert.equal((await lookup(config, 'typescript', alias)).enabled, false);
	assert.notEqual((await lookup(config, 'typescript', { ...alias, isVulnerabilityAlert: true })).enabled, false);
	assert.notEqual((await lookup(config, 'typescript', { ...alias, manager: 'custom.jsonata' })).enabled, false);
});

test('nice resolves relative components at the consumer ref and Beepboop at its own ref', async () => {
	assert.ok(visitedPresets.merged.includes(beepboop));
	for (const entry of (await preset('nice')).extends.filter((name) => name.startsWith('./'))) {
		assert.ok(visitedPresets.merged.includes(prefix + entry.slice(2) + '#test-ref'), entry);
	}
	const consumer = JSON.parse(await readFile(new URL('../../renovate.json', import.meta.url), 'utf8'));
	const { config } = await resolveConfigPresets(consumer);
	assert.deepEqual(config.customManagers, nice.customManagers);
	assert.deepEqual(config.packageRules, nice.packageRules);
	for (const name of ['actions-anchors', 'mise-annotations', 'dprint-plugins', 'toolchain-go']) {
		for (const manager of (await preset(name)).customManagers) {
			assert.equal(nice.customManagers.filter((item) => item.matchStrings[0] === manager.matchStrings[0]).length, 1);
		}
	}
});

test('nice raises the go directive with the toolchain on a new Go release', async () => {
	const go = { manager: 'gomod', datasource: 'golang-version', depType: 'golang', updateType: 'minor' };
	const directive = await lookup(nice, 'go', go);
	assert.notEqual(directive.enabled, false);
	assert.equal(directive.rangeStrategy, 'bump');
	assert.equal(directive.groupSlug, 'go-release');
	assert.equal((await lookup(nice, 'go', { ...go, depType: 'toolchain' })).groupSlug, 'go-release');
});

test('nice honors rolling Beepboop actions with native and anchored declarations', async () => {
	for (const manager of ['github-actions', 'regex']) {
		const action = { manager, datasource: 'github-tags', depType: 'action', currentValue: 'v1', pinDigests: true };
		const rolling = await lookup(nice, 'kjanat/beepboop', action);
		assert.equal(rolling.enabled, false);
		assert.equal(rolling.pinDigests, false);
		assert.notEqual((await lookup(nice, 'actions/checkout', action)).enabled, false);
		assert.notEqual((await lookup(nice, 'kjanat/beepboop', { ...action, depType: 'workflow' })).enabled, false);
	}
});

test('nice automerges the routine dev batch and keeps specialized and urgent updates separate', async () => {
	const dev = await lookup(nice, 'eslint-plugin-react');
	assert.equal(dev.groupSlug, 'weekly-dev-dependencies');
	assert.equal(dev.automerge, true);
	assert.equal(dev.ignoreTests, false);
	assert.deepEqual(dev.schedule, ['* * * * 1']);
	assert.equal(dev.minimumReleaseAge, '24 hours');
	for (const extras of [
		{ depType: 'dependencies' },
		{ isBreaking: true },
		{ updateType: 'major' },
		{ datasource: 'github-release-attachments' },
	]) {
		assert.notEqual((await lookup(nice, 'eslint-plugin-react', extras)).automerge, true);
	}
	assert.equal((await lookup(nice, 'eslint-plugin-react', { updateType: 'major' })).dependencyDashboardApproval, true);
	assert.equal(nice.lockFileMaintenance.enabled, true);
	assert.equal(nice.lockFileMaintenance.automerge, false);
	for (const [name, group] of [
		['typescript', 'typescript-tooling'],
		['vitepress', 'vite-docs'],
		['workerd', 'cloudflare-workers'],
	]) {
		const tool = await lookup(nice, name);
		assert.equal(tool.groupSlug, group);
		assert.notEqual(tool.enabled, false);
		assert.notEqual(tool.automerge, true);
		const urgent = await lookup(nice, name, { ...nice.vulnerabilityAlerts, isVulnerabilityAlert: true });
		assert.equal(urgent.groupName, null);
		assert.equal(urgent.automerge, false);
		assert.deepEqual(urgent.schedule, []);
	}
});

test('nice keeps Fujo crates together across release types and leaves security fixes separate', async () => {
	const cargo = { manager: 'cargo', datasource: 'crate', depType: 'build-dependencies' };
	for (const [name, updateType] of [
		['fujo', 'major'],
		['fujo-core', 'minor'],
		['fujo-complete', 'patch'],
	]) {
		const dep = await lookup(nice, name, { ...cargo, updateType });
		assert.equal(dep.groupName, 'Fujo');
		assert.equal(dep.groupSingleUpdates, true);
		assert.equal(dep.separateMajorMinor, false);
		if (updateType === 'major') assert.equal(dep.dependencyDashboardApproval, true);
	}
	assert.notEqual((await lookup(nice, 'fujother', cargo)).groupName, 'Fujo');
	assert.notEqual((await lookup(nice, 'fujo-core')).groupName, 'Fujo');
	const urgent = await lookup(nice, 'fujo-core', { ...cargo, ...nice.vulnerabilityAlerts, isVulnerabilityAlert: true });
	assert.equal(urgent.groupName, null);
	assert.equal(urgent.automerge, false);
});

test('nice groups routine Go library updates and enables tidy for dependent modules', async () => {
	assert.ok(nice.gomod.postUpdateOptions.includes('gomodTidyAll'));
	for (const depType of ['require', 'indirect']) {
		const dep = { manager: 'gomod', datasource: 'go', depType };
		const routine = await lookup(nice, 'example.org/lib', dep);
		assert.equal(routine.groupSlug, 'go-libraries');
		const major = await lookup(nice, 'example.org/lib', { ...dep, updateType: 'major' });
		assert.notEqual(major.groupSlug, 'go-libraries');
		const urgent = await lookup(nice, 'example.org/lib', {
			...dep,
			...nice.vulnerabilityAlerts,
			isVulnerabilityAlert: true,
		});
		assert.equal(urgent.groupName, null);
	}
});

test('nice groups Wrangler with Workers by default and permits the Astro override', async () => {
	const wrangler = await lookup(nice, 'wrangler');
	assert.equal(wrangler.groupSlug, 'cloudflare-workers');
	assert.equal(wrangler.minimumReleaseAge, null);
	assert.ok(wrangler.addLabels.includes('dependencies: toolchain'));
	assert.deepEqual(wrangler.schedule, ['* 7-9 * * *']);
	const peer = await lookup(nice, 'workerd', { manager: 'bun', depType: 'bun.catalog.default' });
	assert.equal(peer.groupSlug, wrangler.groupSlug);
	assert.deepEqual(peer.schedule, wrangler.schedule);
	assert.equal(peer.minimumReleaseAge, '24 hours');
	const { config } = await resolveConfigPresets({ extends: [hostedNice, prefix + 'astro-cloudflare#test-ref'] });
	assert.equal((await lookup(config, 'wrangler')).groupSlug, 'astro-cloudflare');
	assert.equal((await lookup(config, 'wrangler', { manager: 'mise' })).groupSlug, 'cloudflare-workers');
});
