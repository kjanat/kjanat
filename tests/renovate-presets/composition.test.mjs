import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

const root = process.env.RENOVATE_PACKAGE_ROOT;
assert.ok(root, 'Set RENOVATE_PACKAGE_ROOT to the installed Renovate package directory');
const fromRenovate = (path) => import(pathToFileURL(join(root, 'dist', path)).href);
const { mergeChildConfig } = await fromRenovate('config/utils.js');
const { applyPackageRules } = await fromRenovate('util/package-rules/index.js');
const { resolveConfigPresets } = await fromRenovate('config/presets/index.js');

const preset = async (name) =>
	JSON.parse(await readFile(new URL(`../../configs/renovate/${name}.json`, import.meta.url), 'utf8'));

async function combine(...names) {
	return (await Promise.all(names.map(preset))).reduce(mergeChildConfig, {});
}

// Inlines relative `./name` extends from this repository, so Renovate can then
// resolve the inherited internal presets (such as `config:recommended`) offline.
async function inlineLocalPresets(config) {
	const { extends: entries = [], ...rest } = config;
	let resolved = {};
	for (const entry of entries) {
		const local = /^\.\/([\w-]+)$/.exec(entry);
		resolved = mergeChildConfig(
			resolved,
			local ? await inlineLocalPresets(await preset(local[1])) : { extends: [entry] },
		);
	}
	return mergeChildConfig(resolved, rest);
}

async function resolveEffective(...names) {
	const { config } = await resolveConfigPresets(await inlineLocalPresets(await combine(...names)));
	return config;
}

test('extractors compose with the base without adding schedule or automerge policies', async () => {
	const config = await combine('base', 'actions-anchors', 'mise-annotations', 'dprint-plugins', 'bun-catalogs');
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
	const config = await combine('bun-catalogs', 'effect-tsgo');
	const { extractPackageFile } = await fromRenovate('modules/manager/custom/jsonata/index.js');
	const manifest = { catalogs: { tools: { tsc: 'npm:typescript@5', oxlint: '1', 'oxlint-tsgolint': '0.1' } } };
	const [manager] = config.customManagers;
	const { deps } = await extractPackageFile(JSON.stringify(manifest), 'package.json', manager);
	assert.deepEqual(deps.map((dep) => dep.packageName), ['typescript', 'oxlint', 'oxlint-tsgolint']);
	for (const dep of deps) {
		const input = { ...config, ...dep, manager: manager.customType };
		assert.equal((await applyPackageRules(input)).enabled, false);
		assert.notEqual((await applyPackageRules({ ...input, isVulnerabilityAlert: true })).enabled, false);
		assert.notEqual((await applyPackageRules({ ...input, depType: 'other' })).enabled, false);
	}
});

test('nice keeps all hosted components on the same ref', async () => {
	const { parsePreset } = await fromRenovate('config/presets/parse.js');
	const { canonicalizeRelativePresets } = await fromRenovate('config/presets/relative.js');
	const prefix = 'github>kjanat/kjanat//configs/renovate/';
	const nice = await preset('nice');
	canonicalizeRelativePresets(nice, parsePreset(prefix + 'nice#example-ref'));
	const components = ['base', 'weekly', 'cooldown', 'weekly-devdeps', 'security'];
	assert.deepEqual(
		nice.extends,
		components.map((name) => prefix + name + '#example-ref'),
	);
	const config = await combine(...components);
	assert.deepEqual(config.schedule, ['* * * * 1']);
	assert.equal(config.minimumReleaseAge, '24 hours');
	assert.equal(config.vulnerabilityAlerts.minimumReleaseAge, null);
	assert.equal(config.vulnerabilityAlerts.automerge, false);
	assert.ok(config.addLabels.includes('dependencies'));
	assert.equal(config.automerge, undefined);
	// `base` extends `config:recommended`, which brings its own custom managers
	// (tsconfig replacements and the PHP runtime extractor). `nice` must not add
	// the optional catalogue or other extractors on top of those.
	const base = await resolveEffective('base');
	const effective = await resolveEffective(...components);
	assert.ok(base.customManagers.length > 0);
	assert.deepEqual(effective.customManagers, base.customManagers);
});

test('Wrangler cohorts preserve the base exemption and the narrower Astro grouping', async () => {
	const nice = await preset('nice');
	const config = await combine(...nice.extends.map((name) => name.slice(2)), 'wrangler', 'astro-cloudflare');
	const lookup = (depName, manager = 'bun') =>
		applyPackageRules({
			...config,
			manager,
			datasource: 'npm',
			depType: 'devDependencies',
			depName,
			packageName: depName,
			updateType: 'patch',
		});
	const wrangler = await lookup('wrangler');
	assert.equal(wrangler.groupSlug, 'astro-cloudflare');
	assert.equal(wrangler.minimumReleaseAge, null);
	assert.ok(wrangler.addLabels.includes('dependencies: toolchain'));
	const mise = await lookup('wrangler', 'mise');
	assert.equal(mise.groupSlug, 'cloudflare-workers');
	assert.equal(mise.minimumReleaseAge, null);
	const peer = await lookup('workerd', 'custom.jsonata');
	assert.equal(peer.groupSlug, 'cloudflare-workers');
	assert.deepEqual(peer.schedule, wrangler.schedule);
	assert.equal(peer.minimumReleaseAge, '24 hours');
	const unrelated = await lookup('eslint-plugin-react');
	assert.deepEqual(unrelated.schedule, ['* * * * 1']);
	assert.equal(unrelated.groupSlug, 'weekly-dev-dependencies');
});
