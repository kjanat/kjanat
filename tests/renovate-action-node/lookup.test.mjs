import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { beforeEach, test } from 'node:test';
import { pathToFileURL } from 'node:url';

import { buildPreset } from '../../scripts/renovate-action-node.mjs';

assert.ok(process.env.RENOVATE_PACKAGE_ROOT, 'Set RENOVATE_PACKAGE_ROOT to the installed renovate package directory');
const packageRoot = resolve(process.env.RENOVATE_PACKAGE_ROOT);
const renovate = (file) => import(pathToFileURL(resolve(packageRoot, 'dist', file)).href);
process.env.LOG_LEVEL ??= 'error';
await renovate('expose.js');
const { init: initLogger } = await renovate('logger/index.js');
await initLogger();
const { getConfig } = await renovate('config/defaults.js');
const { GlobalConfig } = await renovate('config/global.js');
const { getDatasourceFor } = await renovate('modules/datasource/common.js');
const { setNpmrc } = await renovate('modules/datasource/npm/index.js');
const { extractPackageJson } = await renovate('modules/manager/npm/extract/common/package-file.js');
const { updateDependency } = await renovate('modules/manager/npm/update/dependency/index.js');
const { applyPackageRules } = await renovate('util/package-rules/index.js');
const { lookupUpdates } = await renovate('workers/repository/process/lookup/index.js');
const { generateBranchName } = await renovate('workers/repository/updates/branch-name.js');
const memoryCache = await renovate('util/cache/memory/index.js');

// Published release metadata, sampled from https://nodejs.org/dist/index.json
// and https://registry.npmjs.org/@types%2fnode. Keep the catalogues deliberately
// small: Node and @types/node have independent patch/minor versions.
const nodeCatalogue = [
	{ version: 'v22.1.0', date: '2024-05-02', lts: false },
	{ version: 'v22.2.0', date: '2024-05-15', lts: false },
	{ version: 'v24.0.0', date: '2025-05-06', lts: false },
	{ version: 'v24.1.0', date: '2025-05-20', lts: false },
	{ version: 'v24.11.0', date: '2025-10-28', lts: 'Krypton' },
	{ version: 'v24.11.1', date: '2025-11-11', lts: 'Krypton' },
	{ version: 'v25.1.0', date: '2025-10-28', lts: false },
	{ version: 'v25.2.0', date: '2025-11-11', lts: false },
	{ version: 'v26.1.0', date: '2026-05-12', lts: false },
];
const typesTimes = {
	'22.1.0': '2024-08-02T11:07:12.369Z',
	'24.0.0': '2025-06-10T02:18:08.505Z',
	'24.1.0': '2025-07-22T11:34:37.509Z',
	'24.11.0': '2026-02-28T03:35:35.460Z',
	'24.11.1': '2026-03-05T23:32:56.384Z',
	'24.11.2': '2026-03-06T00:58:13.584Z',
	'25.1.0': '2026-01-28T16:44:08.425Z',
};
const typesCatalogue = {
	name: '@types/node',
	'dist-tags': { latest: '25.1.0' },
	versions: Object.fromEntries(Object.keys(typesTimes).map((version) => [version, { version }])),
	time: typesTimes,
};

beforeEach(() => {
	memoryCache.init();
	GlobalConfig.set({ platform: 'local' });
	setNpmrc('');
});

function mockCatalogues(t, { types = typesCatalogue, node = nodeCatalogue } = {}) {
	const requests = [];
	for (const datasource of ['node-version', 'npm']) {
		t.mock.method(getDatasourceFor(datasource).http, 'getJson', async (url, _options, schema) => {
			requests.push({ datasource, url });
			if (datasource === 'node-version') {
				assert.equal(url, 'https://nodejs.org/dist/index.json');
			} else {
				assert.match(url, /^https:\/\/(?:registry\.npmjs\.org|registry\.example\.test\/npm)\/@types%2Fnode$/);
			}
			const body = structuredClone(datasource === 'node-version' ? node : types);
			return {
				body: schema.parse(body),
				headers: { 'cache-control': 'public' },
				statusCode: 200,
			};
		});
	}
	return requests;
}

async function dependency(currentValue, overrides = {}, major = 24) {
	const config = {
		...getConfig(),
		...buildPreset(major),
		manager: 'mise',
		packageFile: 'mise.toml',
		datasource: 'node-version',
		depName: 'node',
		packageName: 'node',
		versioning: 'node',
		currentValue,
		npmrc: '',
		...overrides,
	};
	return applyPackageRules(config, 'test');
}

function typesDependency(currentValue, overrides = {}, major = 24) {
	return dependency(
		currentValue,
		{
			manager: 'npm',
			packageFile: 'package.json',
			depType: 'devDependencies',
			datasource: 'npm',
			depName: '@types/node',
			packageName: '@types/node',
			versioning: 'npm',
			...overrides,
		},
		major,
	);
}

function nodeRuntimeDependency(currentValue, overrides = {}, major = 24) {
	return dependency(
		currentValue,
		{ manager: 'npm', packageFile: 'package.json', depType: 'devEngines.runtime', ...overrides },
		major,
	);
}

async function updates(config) {
	assert.ok(['node-version', 'npm'].includes(config.datasource), 'Keep the native catalogue datasource');
	assert.ok(['node', '@types/node'].includes(config.packageName), 'Keep the original package identity');
	const result = (await lookupUpdates(config)).unwrap();
	assert.equal(result.ok, true, `Lookup failed: ${String(result.err)}`);
	assert.deepEqual(result.val.warnings, []);
	return result.val.updates;
}

function expectUpdate(result, newValue, newVersion, updateType) {
	const update = result.find((candidate) => candidate.newValue === newValue);
	assert.ok(update, `Expected ${newValue}; received ${JSON.stringify(result)}`);
	assert.equal(update.newVersion.replace(/^v/, ''), newVersion);
	assert.equal(update.updateType, updateType);
}

test('full Node pins receive both minor and patch releases inside the runner major', async (t) => {
	mockCatalogues(t);
	expectUpdate(await updates(await dependency('24.1.0')), '24.11.1', '24.11.1', 'minor');
	expectUpdate(await updates(await dependency('24.11.0')), '24.11.1', '24.11.1', 'patch');
	expectUpdate(
		await updates(await dependency('v24.1.0', { manager: 'nvm', packageFile: '.nvmrc' })),
		'24.11.1',
		'24.11.1',
		'minor',
	);
});

test('caret types ranges receive their own real minor and patch releases', async (t) => {
	mockCatalogues(t);
	expectUpdate(await updates(await typesDependency('^24.1.0')), '^24.11.2', '24.11.2', 'minor');
	expectUpdate(await updates(await typesDependency('^24.11.1')), '^24.11.2', '24.11.2', 'patch');
	expectUpdate(await updates(await typesDependency('24.1.0')), '24.11.2', '24.11.2', 'minor');
});

test('older runtime, tool and types values migrate to real releases in the selected major', async (t) => {
	mockCatalogues(t);
	const runtime = await dependency('22', {
		manager: 'jsonata',
		packageFile: 'action.yml',
		depName: 'GitHub Actions Node runtime',
		versioning: 'npm',
	});
	assert.equal(runtime.groupName, 'GitHub Action Node runtime');
	assert.equal(runtime.automerge, false);
	expectUpdate(await updates(runtime), '24', '24.11.1', 'major');
	expectUpdate(await updates(await dependency('22.1.0')), '24.11.1', '24.11.1', 'major');
	expectUpdate(await updates(await typesDependency('^22.1.0')), '^24.11.2', '24.11.2', 'major');
});

test('pins ahead of the selected major roll back through their native catalogues', async (t) => {
	mockCatalogues(t);
	expectUpdate(await updates(await dependency('25.1.0')), '24.11.1', '24.11.1', 'rollback');
	expectUpdate(await updates(await dependency('25')), '24', '24.11.1', 'rollback');
	expectUpdate(await updates(await typesDependency('^25.1.0')), '^24.11.2', '24.11.2', 'rollback');
	expectUpdate(
		await updates(await typesDependency('^25.1.0', { depType: 'dependencies' })),
		'^24.11.2',
		'24.11.2',
		'rollback',
	);
});

test('major, patch and rollback changes share one Renovate branch', async (t) => {
	mockCatalogues(t);
	const configs = [await nodeRuntimeDependency('22'), await typesDependency('~24.11.1'), await dependency('26.1.0')];
	const branches = [];
	for (const config of configs) {
		const [update] = await updates(config);
		assert.ok(update);
		const upgrade = { ...config, ...update };
		generateBranchName(upgrade);
		branches.push(upgrade.branchName);
	}
	assert.deepEqual(branches, Array(3).fill('renovate/github-action-node-runtime'));
});

test('mise lockfile-only updates retain the native selector on either side of the runner major', async (t) => {
	mockCatalogues(t);
	for (const major of [22, 25]) {
		const config = await dependency(String(major), {
			lockedVersion: `${major}.1.0`,
			allowedVersions: `/^(?:v)?${major}(?:\\.|-|\\+|$)/`,
			isLockfileOnly: true,
			rangeStrategy: 'update-lockfile',
		});
		assert.equal(config.rangeStrategy, 'update-lockfile');
		assert.equal(config.allowedVersions, `/^(?:v)?${major}(?:\\.|-|\\+|$)/`);
		assert.ok(!config.extractVersion);
		const result = await updates(config);
		assert.equal(result.length, 1);
		assert.equal(result[0].newVersion.replace(/^v/, ''), `${major}.2.0`);
	}
});

test('devEngines.runtime migrates, rolls back and receives maintenance within the runner major', async (t) => {
	mockCatalogues(t);
	const runtime = await nodeRuntimeDependency('22');
	assert.equal(runtime.groupName, 'GitHub Action Node runtime');
	assert.equal(runtime.automerge, false);
	expectUpdate(await updates(runtime), '24', '24.11.1', 'major');
	expectUpdate(await updates(await nodeRuntimeDependency('25')), '24', '24.11.1', 'rollback');
	expectUpdate(await updates(await nodeRuntimeDependency('24.1.0')), '24.11.1', '24.11.1', 'minor');
});

test('real npm extraction and updates keep Node 26 out of the actions-shells manifest', async (t) => {
	mockCatalogues(t);
	const manifest = {
		name: '@kjanat/actions-shells',
		engines: { node: '^24 || ^26' },
		devEngines: { runtime: { name: 'node', version: '24' } },
		devDependencies: { '@types/node': '~24.11.0' },
		peerDependencies: { '@types/node': '^24 || ^26' },
		volta: { node: '26.1.0' },
	};
	let fileContent = JSON.stringify(manifest, null, 2);
	const { deps } = extractPackageJson(manifest, 'package.json');
	const getConfigFor = (depType) => {
		const dep = deps.find((candidate) => candidate.depType === depType);
		assert.ok(dep, depType);
		return dependency(dep.currentValue, {
			manager: 'npm',
			packageFile: 'package.json',
			versioning: 'npm',
			...dep,
			packageName: dep.packageName ?? dep.depName,
		});
	};
	const runtime = await getConfigFor('devEngines.runtime');
	assert.equal(runtime.allowedVersions, '>=24 <25');
	assert.deepEqual(await updates(runtime), []);
	for (const [depType, newValue, newVersion, updateType] of [
		['volta', '24.11.1', '24.11.1', 'rollback'],
		['devDependencies', '~24.11.2', '24.11.2', 'patch'],
	]) {
		const config = await getConfigFor(depType);
		expectUpdate(await updates(config), newValue, newVersion, updateType);
		fileContent = await updateDependency({ fileContent, upgrade: { ...config, newValue } });
		assert.ok(fileContent);
	}
	assert.deepEqual(JSON.parse(fileContent), {
		...manifest,
		volta: { node: '24.11.1' },
		devDependencies: { '@types/node': '~24.11.2' },
	});
	for (const depType of ['engines', 'peerDependencies']) {
		const config = await getConfigFor(depType);
		assert.equal(config.allowedVersions, undefined);
		assert.notEqual(config.groupName, 'GitHub Action Node runtime');
	}
});

test('floating and compound selectors cannot bypass the managed pin rules', async () => {
	for (const config of [
		await dependency('lts/*', { manager: 'nvm', packageFile: '.nvmrc' }),
		await dependency('latest'),
		await nodeRuntimeDependency('>=24'),
		await nodeRuntimeDependency('^24 || ^26', { depType: 'volta' }),
		await typesDependency('^24 || ^26'),
	]) {
		assert.equal(config.enabled, false);
		assert.ok(!config.extractVersion);
	}
});

test('sharing the native lookup cache does not mix current pins or mutate the release catalogue', async (t) => {
	const requests = mockCatalogues(t);
	for (const current of ['25.1.0', '24.1.0', '24.11.0', '22.1.0', '24.11.1']) {
		const result = await updates(await dependency(current));
		if (current === '24.11.1') assert.deepEqual(result, []);
		else assert.ok(result.some((update) => update.newValue === '24.11.1'));
	}
	for (const current of ['^25.1.0', '^24.1.0', '^24.11.1', '^24.11.2']) {
		const result = await updates(await typesDependency(current));
		if (current === '^24.11.2') assert.deepEqual(result, []);
		else assert.ok(result.some((update) => update.newValue === '^24.11.2'));
	}
	assert.equal(requests.filter((request) => request.datasource === 'node-version').length, 1);
	assert.equal(requests.filter((request) => request.datasource === 'npm').length, 1);
});

test('a synthetic runner major does not invent an unavailable Node or types version', async (t) => {
	mockCatalogues(t, { node: nodeCatalogue.filter((release) => !release.version.startsWith('v26.')) });
	assert.deepEqual(await updates(await dependency('24.1.0', {}, 26)), []);
	assert.deepEqual(await updates(await typesDependency('^24.1.0', {}, 26)), []);
	assert.deepEqual(
		await updates(
			await dependency(
				'24',
				{
					manager: 'jsonata',
					packageFile: 'action.yml',
					depName: 'GitHub Actions Node runtime',
					versioning: 'npm',
				},
				26,
			),
		),
		[],
	);
});

test('a runner-selected published Node major is not blocked just because it is not LTS', async (t) => {
	mockCatalogues(t);
	expectUpdate(await updates(await dependency('24.11.1', {}, 25)), '25.2.0', '25.2.0', 'major');
	expectUpdate(
		await updates(
			await dependency(
				'24',
				{
					manager: 'jsonata',
					packageFile: 'action.yml',
					depName: 'GitHub Actions Node runtime',
					versioning: 'npm',
				},
				25,
			),
		),
		'25',
		'25.2.0',
		'major',
	);
});

test('types retain a scoped npmrc registry and only use releases available there', async (t) => {
	const mirror = structuredClone(typesCatalogue);
	delete mirror.versions['24.11.2'];
	delete mirror.time['24.11.2'];
	const requests = mockCatalogues(t, { types: mirror });
	const config = await typesDependency('^24.1.0', {
		npmrc: '@types:registry=https://registry.example.test/npm/\n',
	});
	expectUpdate(await updates(config), '^24.11.1', '24.11.1', 'minor');
	assert.deepEqual(requests, [
		{
			datasource: 'npm',
			url: 'https://registry.example.test/npm/@types%2Fnode',
		},
	]);
});

test('an explicit consumer npm registry is preserved during an ahead-pin rollback', async (t) => {
	const requests = mockCatalogues(t);
	const config = await typesDependency('^25.1.0', {
		registryUrls: ['https://registry.example.test/npm/'],
	});
	assert.deepEqual(config.registryUrls, ['https://registry.example.test/npm/']);
	expectUpdate(await updates(config), '^24.11.2', '24.11.2', 'rollback');
	assert.deepEqual(requests, [
		{
			datasource: 'npm',
			url: 'https://registry.example.test/npm/@types%2Fnode',
		},
	]);
});

test('types are not invented when the consumer registry has no release in the runner major', async (t) => {
	const mirror = structuredClone(typesCatalogue);
	for (const version of Object.keys(mirror.versions)) {
		if (version.startsWith('24.')) {
			delete mirror.versions[version];
			delete mirror.time[version];
		}
	}
	mockCatalogues(t, { types: mirror });
	assert.deepEqual(
		await updates(
			await typesDependency('^22.1.0', {
				registryUrls: ['https://registry.example.test/npm/'],
			}),
		),
		[],
	);
});

test('the preset leaves unrelated and nested dependencies outside the action runtime group', async () => {
	for (const config of [
		await dependency('25.1.0', { packageFile: 'examples/mise.toml' }),
		await dependency('25.1.0', { packageName: 'pnpm', depName: 'pnpm' }),
		await nodeRuntimeDependency('25.1.0', { packageFile: 'examples/package.json' }),
		await nodeRuntimeDependency('25.1.0', { depType: 'engines' }),
		await typesDependency('^25.1.0', { depType: 'peerDependencies' }),
		await typesDependency('^25.1.0', { packageFile: 'examples/package.json' }),
		await dependency('25', {
			manager: 'jsonata',
			packageFile: 'nested/action.yml',
			depName: 'GitHub Actions Node runtime',
		}),
	]) {
		assert.notEqual(config.groupName, 'GitHub Action Node runtime');
		assert.ok(!config.extractVersion, 'Unrelated versions must not be filtered for rollback');
	}
});
