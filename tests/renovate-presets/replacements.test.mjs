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

test('matches the dprint npm package independent of package manager', async () => {
	for (const manager of ['bun', 'npm', 'custom.regex']) {
		const result = await applyPackageRules({ ...preset, manager, packageName: 'dprint', datasource: 'npm' });
		assert.equal(result.replacementName, '@kprint/kprint');
		assert.equal(result.automerge, false);
	}
	for (const input of [
		{ packageName: 'dprint', datasource: 'crate' },
		{ packageName: '@dprint/formatter', datasource: 'npm' },
	]) {
		assert.equal((await applyPackageRules({ ...preset, ...input })).replacementName, undefined);
	}
});

async function migrate(manager, before, version) {
	const extracted = regex.extractPackageFile(before, path, manager);
	assert.equal(extracted.deps.length, 1);
	const dep = extracted.deps[0];
	const config = await applyPackageRules({ ...preset, ...dep, manager: 'custom.regex', packageFile: path });
	assert.equal(config.pinDigests, false);
	assert.equal(config.automerge, false);
	return doAutoReplace(
		{ ...extracted, ...dep, manager: 'regex', packageFile: path, depIndex: 0, newValue: version },
		before,
		false,
	);
}

test('replaces Zig tags and mise SHA pins without changing YAML anchors or comments', async () => {
	const [zig, mise] = preset.customManagers;
	const sha = 'a'.repeat(40);
	const anchored = "      - uses: &zig 'mlugg/setup-zig@v2' # keep this" + '\n      - uses: *zig\n';
	assert.equal(await migrate(zig, anchored, 'v3.1.2'), anchored.replace('mlugg/setup-zig@v2', 'kjanat/setup-zig@v3.1.2'));
	const pinned = '      - uses: &mise "jdx/mise-action@' + sha + '" # v6.1.0\r\n      - uses: *mise\r\n';
	assert.equal(
		await migrate(mise, pinned, 'v6'),
		'      - uses: &mise "kjanat/mise-action@v6"\r\n      - uses: *mise\r\n',
	);
	const split = '      - uses: &mise # shared setup\n          jdx/mise-action@' + sha + ' # keep this\n';
	assert.equal(
		await migrate(mise, split, 'v7'),
		split.replace('jdx/mise-action@' + sha, 'kjanat/mise-action@v7'),
	);
	assert.equal(regex.extractPackageFile('  # - uses: jdx/mise-action@v6\n', path, mise), null);
	const rolling = '      - uses: kjanat/mise-action@v6\n';
	assert.equal(await migrate(mise, rolling, 'v7'), rolling.replace('@v6', '@v7'));
	assert.equal(regex.extractPackageFile('      - uses: kjanat/mise-action@v6.1.0\n', path, mise), null);
});

test('selects the latest rolling mise major instead of point releases', async () => {
	const [, manager] = preset.customManagers;
	const [dep] = regex.extractPackageFile('uses: jdx/mise-action@v6', path, manager).deps;
	const config = await applyPackageRules({ ...preset, ...dep, manager: 'custom.regex', packageFile: path });
	const versioning = getVersioning(dep.versioning);
	const tags = ['v6', 'v6.9.0', 'v7', 'v7.1.0', 'v8.0.0', 'v9-rc.1'];
	const candidates = tags.filter((tag) => matchRegexOrGlob(tag, config.allowedVersions));
	candidates.sort((a, b) => versioning.sortVersions(a, b));
	assert.equal(candidates.at(-1), 'v7');
	assert.equal(
		(await applyPackageRules({
			...preset,
			manager: 'github-actions',
			datasource: 'github-tags',
			depType: 'action',
			depName: 'jdx/mise-action',
			packageName: 'jdx/mise-action',
			currentValue: 'v6',
		})).enabled,
		false,
	);
});
