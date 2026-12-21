import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const root = process.env.RENOVATE_PACKAGE_ROOT;
assert.ok(root);
const load = (path) => import(pathToFileURL(join(root, 'dist', path)).href);
const { init } = await load('logger/index.js');
await init();
const regex = await load('modules/manager/custom/regex/index.js');
const { doAutoReplace } = await load('workers/repository/update/branch/auto-replace.js');
const { matchRegexOrGlob } = await load('util/string-match.js');
const { get: getVersioning } = await load('modules/versioning/index.js');
const { applyPackageRules } = await load('util/package-rules/index.js');
const preset = JSON.parse(await readFile(new URL('../../configs/renovate/replacements.json', import.meta.url), 'utf8'));
const path = '.github/workflows/ci.yml';
const { GlobalConfig } = await load('config/global.js');
let localDir;
before(async () => {
	localDir = await mkdtemp(join(tmpdir(), 'renovate-replacements-'));
	await mkdir(join(localDir, dirname(path)), { recursive: true });
	GlobalConfig.set({ localDir });
});
after(async () => {
	GlobalConfig.reset();
	await rm(localDir, { recursive: true, force: true });
});

const { determineNewReplacementValue } = await load('workers/repository/process/lookup/utils.js');

test('uses npm latest for dprint, regardless of the manager or old range', async () => {
	for (const manager of ['bun', 'npm', 'custom.regex']) {
		for (const currentValue of ['0.1.0', '^0.1.0', '~0.1.0', '0.x', 'latest']) {
			const result = await applyPackageRules({
				...preset,
				manager,
				currentValue,
				packageName: 'dprint',
				datasource: 'npm',
				automerge: true,
			});
			assert.equal(result.replacementName, '@kprint/kprint');
			assert.equal(determineNewReplacementValue(result), 'latest');
			assert.equal(result.automerge, true);
		}
	}
	assert.equal(
		(await applyPackageRules({ ...preset, packageName: 'dprint', datasource: 'crate' })).replacementName,
		undefined,
	);
	const { updateDependency } = await load('modules/manager/npm/update/dependency/index.js');
	const fileContent = JSON.stringify({ devDependencies: { dprint: '^0.1.0' } });
	const updated = await updateDependency({
		fileContent,
		upgrade: { depName: 'dprint', depType: 'devDependencies', newName: '@kprint/kprint', newValue: 'latest' },
	});
	assert.deepEqual(JSON.parse(updated), { devDependencies: { '@kprint/kprint': 'latest' } });
});

const [manager] = preset.customManagers;
async function migrate(before, version) {
	const extracted = regex.extractPackageFile(before, path, manager);
	assert.equal(extracted?.deps.length, 1);
	const [dep] = extracted.deps;
	return doAutoReplace(
		{ ...extracted, ...dep, manager: 'regex', packageFile: path, depIndex: 0, newValue: version },
		before,
		false,
	);
}

test('migrates anchored, quoted and flow Action refs without changing YAML structure', async () => {
	const sha = 'a'.repeat(40);
	const cases = [
		[
			"      - uses: &zig 'mlugg/setup-zig@v2' # keep this\n      - uses: *zig\n",
			'mlugg/setup-zig@v2',
			'kjanat/setup-zig@v3',
		],
		[
			'      - "uses": &mise "jdx/mise-action@' + sha + '" # v6.1.0\r\n      - uses: *mise\r\n',
			'jdx/mise-action@' + sha + '" # v6.1.0',
			'kjanat/mise-action@v6"',
		],
		[
			"      - { 'uses': mlugg/setup-zig@v2, with: { version: 'latest' } }\n",
			'mlugg/setup-zig@v2',
			'kjanat/setup-zig@v3',
		],
		[
			'      - uses: &mise # shared setup\n          jdx/mise-action@' + sha + ' # keep this\n',
			'jdx/mise-action@' + sha,
			'kjanat/mise-action@v6',
		],
		['      - uses: kjanat/mise-action@v6\n', 'kjanat/mise-action@v6', 'kjanat/mise-action@v7'],
	];
	for (const [before, oldRef, newRef] of cases) {
		assert.equal(await migrate(before, newRef.match(/@([^"]+)/)[1]), before.replace(oldRef, newRef));
	}
	assert.equal(regex.extractPackageFile('  # - uses: jdx/mise-action@v6\n', path, manager), null);
	assert.equal(regex.extractPackageFile('      - uses: kjanat/mise-action@v6.1.0\n', path, manager), null);
	assert.equal(
		regex.extractPackageFile('      - uses: jdx/mise-action@v6\n      - uses: mlugg/setup-zig@v2\n', path, manager).deps
			.length,
		2,
	);
});

test('selects rolling majors only and leaves the native manager enabled', async () => {
	for (const upstream of ['jdx/mise-action', 'mlugg/setup-zig']) {
		const [dep] = regex.extractPackageFile('uses: ' + upstream + '@v2', path, manager).deps;
		const config = await applyPackageRules({
			...preset,
			...dep,
			packageName: dep.depName,
			manager: 'custom.regex',
			packageFile: path,
		});
		assert.equal(config.pinDigests, false);
		assert.equal(dep.currentValue, 'v0');
		const versioning = getVersioning(dep.versioning);
		const tags = ['v6', 'v6.9.0', 'v7', 'v7.1.0', 'v8.0.0', 'v9-rc.1'];
		const candidates = tags.filter((tag) => matchRegexOrGlob(tag, config.allowedVersions));
		candidates.sort((a, b) => versioning.sortVersions(a, b));
		assert.equal(candidates.at(-1), 'v7');
		const native = await applyPackageRules({
			...preset,
			manager: 'github-actions',
			datasource: 'github-tags',
			depType: 'action',
			packageName: upstream,
			enabled: true,
		});
		assert.equal(native.enabled, true);
	}
});

const [, renameManager] = preset.customManagers;
const oldName = 'kjanat/dprint-check';
const newName = 'kjanat/kprint-check';
const pin = '29c42153a7346f4d7315883ff7722cfe22cd510c';
const movedTag = 'b6a885d3403db5e40ed59f2c27917d758381f577';
const { getConfig } = await load('config/defaults.js');
const { extractPackageFile } = await load('modules/manager/index.js');
const { getDatasourceFor } = await load('modules/datasource/common.js');
const { lookupUpdates } = await load('workers/repository/process/lookup/index.js');

async function resolveRename(content, packageFile = path) {
	const extracted = await extractPackageFile('jsonata', content, packageFile, renameManager);
	assert.ok(extracted);
	const [dep] = extracted.deps;
	const config = await applyPackageRules({
		...getConfig(),
		...preset,
		...extracted,
		...dep,
		manager: 'jsonata',
		packageName: dep.depName,
		packageFile,
	});
	const result = (await lookupUpdates(config)).unwrap();
	assert.ok(result.ok);
	return { config, result: result.val };
}

test('renames Actions through lookup without changing tags, pins, comments or anchors', async (t) => {
	const requests = new Set();
	t.mock.method(getDatasourceFor('custom.kprint-check-ref').http, 'getJsonUnchecked', async (url) => {
		const prefix = 'https://api.github.com/repos/kjanat/kprint-check/commits/';
		assert.ok(String(url).startsWith(prefix));
		const ref = String(url).slice(prefix.length);
		requests.add(ref);
		return { body: { sha: ref === pin ? pin : movedTag } };
	});

	for (const scalar of [
		oldName + '@v3',
		oldName + '@' + pin + ' # v3',
		'&check "' + oldName + '@' + pin + '" # v3\r\n      - uses: *check',
		'&check ' + oldName + '@' + pin + '\r\n      - uses: *check',
	]) {
		const before = 'jobs:\r\n  format:\r\n    steps:\r\n      - uses: ' + scalar + '\r\n';
		const { config, result } = await resolveRename(before);
		assert.equal(result.updates.length, 1);
		const [update] = result.updates;
		assert.equal(update.updateType, 'replacement');
		assert.equal(update.newName, newName);
		assert.equal(update.newValue, config.currentValue);
		assert.equal(update.newDigest, undefined);
		assert.equal(
			await doAutoReplace({ ...config, ...update, depIndex: 0 }, before, false),
			before.replace(oldName, newName),
		);
	}

	const composite = 'runs:\n  using: composite\n  steps:\n    - { uses: ' + oldName + '@release/v3 }\n';
	const { config, result } = await resolveRename(composite, 'action.yml');
	assert.equal(
		await doAutoReplace({ ...config, ...result.updates[0], depIndex: 0 }, composite, false),
		composite.replace(oldName, newName),
	);
	assert.deepEqual(requests, new Set(['v3', pin, 'release%2Fv3']));
});

test('does not propose a rename when the destination ref cannot be looked up', async (t) => {
	t.mock.method(getDatasourceFor('custom.kprint-check-ref').http, 'getJsonUnchecked', async (url) => {
		assert.equal(String(url), 'https://api.github.com/repos/kjanat/kprint-check/commits/gone');
		// GitHub's 404 error body has no commit SHA.
		return { body: { message: 'Not Found' } };
	});
	const { result } = await resolveRename('jobs:\n  format:\n    steps:\n      - uses: ' + oldName + '@gone\n');
	assert.deepEqual(result.updates, []);
	assert.equal(result.warnings.length, 1);
});

test('limits the rename to real Actions steps and leaves other dependency rules alone', async () => {
	const before = 'jobs:\n  format:\n    steps:\n      - run: |\n          uses: ' + oldName + '@v3\n';
	assert.equal(await extractPackageFile('jsonata', before, path, renameManager), null);
	assert.equal(
		renameManager.managerFilePatterns.some((pattern) => matchRegexOrGlob('.mise.toml', pattern)),
		false,
	);
	for (const [managerName, depType, packageName, datasource, enabled] of [
		['github-actions', 'action', oldName, 'github-tags', false],
		['custom.regex', 'action', oldName, 'github-digest', false],
		['custom.regex', 'mise-tool', oldName, 'github-tags', true],
		['github-actions', 'action', newName, 'github-tags', true],
		['custom.jsonata', undefined, newName, 'custom.kprint-check-ref', false],
	]) {
		const config = await applyPackageRules({
			...preset,
			manager: managerName,
			depType,
			packageName,
			datasource,
			enabled: true,
		});
		assert.equal(config.replacementName, undefined);
		assert.equal(config.enabled, enabled);
	}
});
