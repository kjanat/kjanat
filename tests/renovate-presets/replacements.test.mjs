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

test('renames dprint-check without changing the action ref or YAML', async () => {
	const actions = await load('modules/manager/github-actions/index.js');
	const { addReplacementUpdateIfValid } = await load('workers/repository/process/lookup/utils.js');
	const sha = 'a'.repeat(40);
	for (const ref of ['v3', sha + ' # v3.2.0']) {
		const before =
			'jobs:\n  format:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: kjanat/dprint-check@' + ref + '\n';
		const extracted = await actions.extractPackageFile(before, path, {});
		const [dep] = extracted.deps.filter(({ depName }) => depName === 'kjanat/dprint-check');
		assert.ok(dep);
		const config = await applyPackageRules({
			...preset,
			...dep,
			packageName: dep.depName,
			manager: 'github-actions',
			packageFile: path,
		});
		const updates = [];
		addReplacementUpdateIfValid(updates, config);
		assert.equal(updates.length, 1);
		assert.equal(
			await doAutoReplace({ ...config, ...updates[0], depIndex: 0 }, before, false),
			before.replace('kjanat/dprint-check', 'kjanat/kprint-check'),
		);
	}
});

test('renames anchored dprint-check refs without touching quotes, hints or aliases', async () => {
	const { addReplacementUpdateIfValid } = await load('workers/repository/process/lookup/utils.js');
	const { customManagers: [anchorManager] } = JSON.parse(
		await readFile(new URL('../../configs/renovate/actions-anchors.json', import.meta.url), 'utf8'),
	);
	const sha = 'a'.repeat(40);
	for (const scalar of ["'kjanat/dprint-check@v3' # keep this", `"kjanat/dprint-check@${sha}" # v3.2.0`]) {
		const before = `jobs:\r\n  format:\r\n    runs-on: ubuntu-latest\r\n    steps:\r\n      - uses: &check ${scalar}\r\n      - uses: *check\r\n`;
		const extracted = regex.extractPackageFile(before, path, anchorManager);
		const [dep] = extracted.deps;
		const config = await applyPackageRules({
			...preset,
			...dep,
			packageName: dep.depName,
			manager: 'custom.regex',
			packageFile: path,
		});
		const updates = [];
		addReplacementUpdateIfValid(updates, config);
		assert.equal(updates.length, 1);
		assert.equal(
			await doAutoReplace({ ...extracted, ...config, ...updates[0], manager: 'regex', depIndex: 0 }, before, false),
			before.replace('kjanat/dprint-check', 'kjanat/kprint-check'),
		);
	}
});
