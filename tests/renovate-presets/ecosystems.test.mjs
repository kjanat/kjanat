import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { pathToFileURL } from 'node:url';

const renovateRoot = process.env.RENOVATE_PACKAGE_ROOT;
assert.ok(renovateRoot, 'Set RENOVATE_PACKAGE_ROOT to the installed Renovate package directory');
const loadRenovate = (path) => import(pathToFileURL(join(renovateRoot, 'dist', path)).href);
const preset = async (slug) =>
	JSON.parse(await readFile(new URL(`../../configs/renovate/${slug}.json`, import.meta.url), 'utf8'));

const { init } = await loadRenovate('logger/index.js');
await init();
const { GlobalConfig } = await loadRenovate('config/global.js');
const { applyPackageRules } = await loadRenovate('util/package-rules/index.js');
const { doAutoReplace } = await loadRenovate('workers/repository/update/branch/auto-replace.js');
const { getRegexPredicate } = await loadRenovate('util/string-match.js');
const extract = async (manager, content, packageFile, config = {}) => {
	const entry = manager === 'npm' ? 'npm/extract/index.js' : `${manager}/index.js`;
	const { extractPackageFile } = await loadRenovate(`modules/manager/${entry}`);
	return (await extractPackageFile(content, packageFile, config))?.deps ?? [];
};
const localDir = await mkdtemp(join(tmpdir(), 'renovate-ecosystems-'));
GlobalConfig.set({ localDir });
after(async () => {
	GlobalConfig.reset();
	await rm(localDir, { recursive: true, force: true });
});

const rule = (packageRules, manager, dep, updateType = 'patch') =>
	applyPackageRules({ ...dep, manager, packageRules, updateType, packageName: dep.packageName ?? dep.depName });

test('mise numeric declarations retain their precision; lockfile-only updates and other managers are unaffected', async () => {
	const { packageRules } = await preset('mise-precision');
	for (const [manager, currentValue, newValue, enabled] of [
		['mise', '3.15', '3.15.2', false],
		['mise', '26', '26.15.0', false],
		['mise', '3.15.2', '3.16', false],
		['mise', '3.15', '3.16', undefined],
		['mise', 'latest', '3.16.0', undefined],
		['mise', '26', '26', undefined],
		['npm', '3.15', '3.15.2', undefined],
	]) {
		const actual = await rule(packageRules, manager, { depName: 'example', currentValue, newValue });
		assert.equal(actual.enabled, enabled);
	}
});

test('mise precision also applies to annotated selectors, scoped to mise-tool dependencies', async () => {
	const { packageRules } = await preset('mise-precision');
	const { customManagers } = await preset('mise-annotations');
	const content = '[tools]\ntool = "1.2" # renovate: datasource=npm depName=tool';
	const [dep] = await extract('custom/regex', content, 'mise.toml', customManagers[0]);
	assert.equal(dep.depType, 'mise-tool');
	assert.equal((await rule(packageRules, 'regex', { ...dep, newValue: '1.3.4' })).enabled, false);
	assert.notEqual((await rule(packageRules, 'regex', { ...dep, newValue: '1.3' })).enabled, false);
	const other = { ...dep, depType: 'action', newValue: '1.3.4' };
	assert.notEqual((await rule(packageRules, 'regex', other)).enabled, false);
});

test('Go raises the go directive with the toolchain on a new release and batches toolchain patches', async () => {
	const { customManagers, packageRules } = await preset('toolchain-go');
	const [minimum, toolchain] = await extract(
		'gomod',
		'module example.com/mod\n\ngo 1.24\ntoolchain go1.25.0\n',
		'go.mod',
	);
	const directive = await rule(packageRules, 'gomod', minimum, 'minor');
	assert.notEqual(directive.enabled, false);
	assert.equal(directive.rangeStrategy, 'bump');
	assert.equal(directive.groupSlug, 'go-release');
	const allowed = getRegexPredicate(directive.allowedVersions);
	assert.ok(allowed('1.26.0'));
	assert.ok(!allowed('1.26.3'));
	assert.equal((await rule(packageRules, 'gomod', toolchain)).groupSlug, 'go-toolchain');
	assert.equal((await rule(packageRules, 'gomod', toolchain, 'minor')).groupSlug, 'go-release');

	const content = 'go 1.24\r\n\r\ntoolchain go1.25.0\r\n\r\nuse ./module\r\n';
	const [workspace] = await extract('custom/regex', content, 'go.work', customManagers[0]);
	assert.equal(workspace.currentValue, '1.25.0');
	assert.equal((await rule(packageRules, 'regex', workspace)).groupSlug, 'go-toolchain');
	const changed = await doAutoReplace(
		{
			...workspace,
			manager: 'regex',
			packageFile: 'go.work',
			depIndex: 0,
			newValue: '1.25.1',
			...customManagers[0],
		},
		content,
		false,
	);
	assert.equal(changed, content.replace('go1.25.0', 'go1.25.1'));

	const [mise] = await extract('mise', '[tools]\ngo = "1.25.0"\n', 'mise.toml');
	assert.equal((await rule(packageRules, 'mise', mise)).groupSlug, 'go-toolchain');
	const [docker] = await extract('dockerfile', 'FROM golang:1.25.0\n', 'Dockerfile', {});
	assert.equal((await rule(packageRules, 'dockerfile', docker)).groupSlug, 'go-toolchain');
});

test('Go workspace toolchains with a trailing comment are tracked and keep the comment', async () => {
	const { customManagers } = await preset('toolchain-go');
	for (const content of [
		'go 1.24\n\ntoolchain go1.25.0 // pinned toolchain\n\nuse ./module\n',
		'go 1.24\r\n\r\ntoolchain go1.25.0\t// pinned toolchain\r\n',
		'toolchain go1.25.0//pinned\n',
	]) {
		const [workspace] = await extract('custom/regex', content, 'go.work', customManagers[0]);
		assert.equal(workspace.currentValue, '1.25.0', JSON.stringify(content));
		const changed = await doAutoReplace(
			{ ...workspace, manager: 'regex', packageFile: 'go.work', depIndex: 0, newValue: '1.25.1', ...customManagers[0] },
			content,
			false,
		);
		assert.equal(changed, content.replace('toolchain go1.25.0', 'toolchain go1.25.1'));
	}
	const commentedOut = await extract('custom/regex', '// toolchain go1.20.0\n', 'go.work', customManagers[0]);
	assert.equal(commentedOut.length, 0);
});

test('Go workspaces tidy connected modules and group ordinary non-major Go dependencies', async () => {
	const { gomod, packageRules } = await preset('gomod-workspaces');
	assert.deepEqual(gomod.postUpdateOptions, ['gomodTidyAll']);
	const [floor, dependency] = await extract(
		'gomod',
		'module example.com/mod\n\ngo 1.24\nrequire golang.org/x/net v0.1.0\n',
		'go.mod',
	);
	assert.notEqual((await rule(packageRules, 'gomod', floor)).enabled, false);
	assert.equal((await rule(packageRules, 'gomod', dependency)).groupSlug, 'go-libraries');
	assert.equal((await rule(packageRules, 'gomod', dependency, 'major')).groupSlug, undefined);
});

test('JS toolchains batch pins but protect engines floors and exclude ordinary packages', async () => {
	const manifest = JSON.stringify({
		packageManager: 'pnpm@10.0.0',
		engines: { node: '>=22', pnpm: '>=10', bun: '>=1' },
		devEngines: {
			runtime: { name: 'node', version: '24.0.0' },
			packageManager: { name: 'bun', version: '1.1.0' },
		},
		devDependencies: { '@types/node': '^24.0.0', unrelated: '1.0.0' },
	});
	const deps = await extract('npm', manifest, 'package.json');
	for (const [name, type] of [
		['node', 'devEngines.runtime'],
		['pnpm', 'packageManager'],
		['bun', 'devEngines.packageManager'],
	]) {
		const pkg = await preset('toolchain-' + name);
		const pin = deps.find((d) => d.depName === name && d.depType === type);
		assert.ok(pin, `${name} pin`);
		assert.equal((await rule(pkg.packageRules, 'npm', pin)).groupSlug, name + '-toolchain');
		const floor = deps.find((d) => d.depName === name && d.depType === 'engines');
		assert.equal((await rule(pkg.packageRules, 'npm', floor)).enabled, false);
		const [mise] = await extract('mise', `[tools]\n${name} = "22.0.0"\n`, 'mise.toml');
		assert.equal((await rule(pkg.packageRules, 'mise', mise)).groupSlug, name + '-toolchain');
		assert.equal(
			(
				await rule(
					pkg.packageRules,
					'npm',
					deps.find((d) => d.depName === '@types/node'),
				)
			).groupSlug,
			undefined,
		);
	}
});

test('Python groups runtime pins without moving requires-python', async () => {
	const { packageRules } = await preset('toolchain-python');
	const [floor] = await extract(
		'pep621',
		'[project]\nname = "example"\nversion = "1.0.0"\nrequires-python = ">=3.12"\n',
		'pyproject.toml',
	);
	assert.equal((await rule(packageRules, 'pep621', floor)).enabled, false);
	const [runtime] = await extract('pyenv', '3.12.2\n', '.python-version');
	assert.equal((await rule(packageRules, 'pyenv', runtime)).groupSlug, 'python-toolchain');
});

test('ecosystem presets group their compatibility cohorts, not unrelated tools or majors', async () => {
	const deps = await extract(
		'npm',
		JSON.stringify({
			devDependencies: {
				'@astrojs/cloudflare': '^12.0.0',
				'typescript-eslint': '^8.0.0',
				'@shikijs/twoslash': '^3.0.0',
				esbuild: '^0.25.0',
			},
		}),
		'package.json',
	);
	const names = [
		['astro-cloudflare', '@astrojs/cloudflare'],
		['typescript-tooling', 'typescript-eslint'],
		['vite-docs', '@shikijs/twoslash'],
	];
	const packageRules = (await Promise.all(names.map(([slug]) => preset(slug)))).flatMap((p) => p.packageRules);
	for (const [slug, name] of names) {
		const dep = deps.find((d) => d.depName === name);
		const patch = await rule(packageRules, 'npm', dep);
		assert.equal(patch.groupSlug, slug);
		assert.equal(patch.automerge, undefined);
		assert.equal((await rule(packageRules, 'npm', dep, 'major')).groupSlug, undefined);
	}
	assert.equal(
		(
			await rule(
				packageRules,
				'npm',
				deps.find((d) => d.depName === 'esbuild'),
			)
		).groupSlug,
		undefined,
	);

	const wasm = await preset('wasm-tooling');
	const [dep] = await extract('mise', '[tools]\nwasm-tools = "1.2.3"\n', 'mise.toml');
	assert.equal((await rule(wasm.packageRules, 'mise', dep)).groupSlug, 'wasm-tooling');
	assert.equal((await rule(wasm.packageRules, 'cargo', { depName: 'wasmparser' })).groupSlug, 'wasm-tooling');
});

test('loose mise lookup selects a two-component release even when a newer patch exists', async (t) => {
	const { getConfig } = await loadRenovate('config/defaults.js');
	const { getDatasourceFor } = await loadRenovate('modules/datasource/common.js');
	const { lookupUpdates } = await loadRenovate('workers/repository/process/lookup/index.js');
	t.mock.method(getDatasourceFor('github-releases'), 'getReleases', async () => ({
		releases: ['1.2', '1.3', '1.3.4'].map((version) => ({ version })),
	}));
	const { customManagers } = await preset('mise-annotations');
	const [dep] = await extract(
		'custom/regex',
		'[tools]\ntool = "1.2" # renovate: datasource=github-releases depName=example/tool',
		'mise.toml',
		customManagers[0],
	);
	const input = {
		...getConfig(),
		...dep,
		packageName: dep.depName,
		packageFile: 'mise.toml',
		manager: 'regex',
		versioning: 'loose',
	};
	const proposals = async (config) => {
		const result = (await lookupUpdates(await applyPackageRules(config))).unwrap();
		assert.ok(result.ok);
		return result.val.updates.map((update) => update.newValue);
	};
	assert.deepEqual(await proposals(input), ['1.3.4']);
	const { packageRules } = await preset('mise-precision');
	assert.deepEqual(await proposals({ ...input, packageRules }), ['1.3']);
	assert.deepEqual(await proposals({ ...input, packageRules, allowedVersions: '/^1\\.2$/' }), []);
});

test('a datasource rename is removed before Renovate can rewrite an annotated tool', async (t) => {
	const { getConfig } = await loadRenovate('config/defaults.js');
	const { getDatasourceFor } = await loadRenovate('modules/datasource/common.js');
	const { lookupUpdates } = await loadRenovate('workers/repository/process/lookup/index.js');
	const { flattenUpdates } = await loadRenovate('workers/repository/updates/flatten.js');
	const annotations = await preset('mise-annotations');
	const text =
		'[tools]\n"tool-1" = { version = "1", os = ["test-1"] } # renovate: datasource=github-releases depName=old/tool';
	const [dep] = await extract('custom/regex', text, 'mise.toml', annotations.customManagers[0]);
	const config = { ...getConfig(), ...annotations, semanticCommits: 'disabled' };
	t.mock.method(getDatasourceFor('github-releases'), 'getReleases', async () => ({
		releases: [{ version: '1' }],
		replacementName: 'new/tool',
		replacementVersion: '2',
	}));
	const result = (
		await lookupUpdates({
			...config,
			...dep,
			manager: 'regex',
			packageName: dep.depName,
			packageFile: 'mise.toml',
			versioning: 'loose',
		})
	).unwrap();
	assert.ok(result.ok);
	const rename = result.val.updates.find((update) => update.updateType === 'replacement');
	assert.equal(rename?.newName, 'new/tool');
	assert.equal(rename.newValue, '2');
	const packages = { regex: [{ packageFile: 'mise.toml', deps: [{ ...dep, updates: [rename] }] }] };
	assert.equal((await flattenUpdates({ ...config, packageRules: [] }, packages)).length, 1);
	assert.deepEqual(await flattenUpdates(config, packages), []);
});
