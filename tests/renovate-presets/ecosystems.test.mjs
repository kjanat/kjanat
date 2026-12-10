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

test('Go batches explicit go.mod, go.work, mise and Docker toolchains without rewriting the floor', async () => {
	const { customManagers, packageRules } = await preset('toolchain-go');
	const [minimum, toolchain] = await extract(
		'gomod',
		'module example.com/mod\n\ngo 1.24\ntoolchain go1.25.0\n',
		'go.mod',
	);
	assert.equal((await rule(packageRules, 'gomod', minimum)).enabled, false);
	assert.equal((await rule(packageRules, 'gomod', toolchain)).groupSlug, 'go-toolchain');
	assert.equal((await rule(packageRules, 'gomod', toolchain, 'minor')).groupSlug, undefined);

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
	assert.equal((await rule(packageRules, 'gomod', floor)).enabled, false);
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

test('fork opt-in is independent of grouping, scheduling and automerge', async () => {
	const { $schema, description, ...settings } = await preset('forks');
	assert.deepEqual(settings, { forkProcessing: 'enabled' });
});

test('extending the forks preset does not enable an autodiscovered fork; a root forkProcessing setting does', async () => {
	const api = (await loadRenovate('modules/platform/api.js')).default;
	const { setPlatformApi } = await loadRenovate('modules/platform/index.js');
	const { initApis } = await loadRenovate('workers/repository/init/apis.js');
	const forks = await preset('forks');
	assert.match(forks.description, /directly in its root configuration/);
	const skipped = async (repoConfig) => {
		api.set('github', {
			initRepo: async () => ({ defaultBranch: 'master', isFork: true }),
			getJsonFile: async () => repoConfig,
		});
		setPlatformApi('github');
		try {
			await initApis({ forkProcessing: 'auto' });
			return false;
		} catch (error) {
			assert.equal(error.message, 'fork');
			return true;
		}
	};
	assert.equal(await skipped({ extends: ['github>kjanat/kjanat//configs/renovate/forks'] }), true);
	assert.equal(await skipped({ forkProcessing: 'enabled', extends: ['github>kjanat/kjanat//configs/renovate/forks'] }), false);
});
