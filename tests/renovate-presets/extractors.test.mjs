import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';

const renovateRoot = process.env.RENOVATE_PACKAGE_ROOT;
assert.ok(renovateRoot, 'Set RENOVATE_PACKAGE_ROOT to the installed Renovate package directory');
const load = (path) => import(pathToFileURL(join(renovateRoot, 'dist', path)).href);

const { init } = await load('logger/index.js');
await init();
const { GlobalConfig } = await load('config/global.js');
const { matchRegexOrGlob } = await load('util/string-match.js');
const regex = await load('modules/manager/custom/regex/index.js');
const jsonata = await load('modules/manager/custom/jsonata/index.js');
const githubActions = await load('modules/manager/github-actions/index.js');
const mise = await load('modules/manager/mise/index.js');
const { doAutoReplace } = await load('workers/repository/update/branch/auto-replace.js');

const config = async (slug) =>
	JSON.parse(await readFile(new URL(`../../configs/renovate/${slug}.json`, import.meta.url), 'utf8')).customManagers;
const deps = (result) => result?.deps ?? [];
const workflowPath = '.github/workflows/test.yml';

let localDir;
before(async () => {
	localDir = await mkdtemp(join(tmpdir(), 'renovate-presets-'));
	await mkdir(join(localDir, dirname(workflowPath)), { recursive: true });
	GlobalConfig.set({ localDir });
});
after(async () => {
	GlobalConfig.reset();
	await rm(localDir, { recursive: true, force: true });
});

const sha = 'a'.repeat(40);
const newSha = 'b'.repeat(40);
const workflow = [
	'jobs:',
	'  test:',
	'    runs-on: ubuntu-latest',
	'    steps:',
	'      - uses: &v7 actions/checkout@v7 # preserved note',
	'      - uses: *v7',
	'      - uses: actions/setup-node@v6',
	'      - uses: &subpath "owner/tools/nested/action@main"',
	`      - uses: &pinned 'owner/test@${sha}' # v1.2.3 pinned comment`,
	`      - uses: &untracked owner/repo@${sha}`,
	'      - uses: &local ./local/action',
	'      # - uses: &example owner/repo@v1',
	'  downstream:',
	'    uses: &workflow owner/ci/.github/workflows/common.yml@v1',
	'',
].join('\n');

async function rewrite(manager, content, packageFile, extractor, dependencyIndex, update) {
	const extracted = await extractor.extractPackageFile(content, packageFile, manager);
	const original = extracted.deps[dependencyIndex];
	return doAutoReplace(
		{
			...extracted,
			...original,
			manager: manager.customType,
			packageFile,
			depIndex: dependencyIndex,
			autoReplaceGlobalMatch: false,
			...update,
		},
		content,
		false,
	);
}

describe('Actions YAML anchors', () => {
	it('disjointly extracts anchor declarations and ordinary native dependencies', async () => {
		const [manager] = await config('actions-anchors');
		const custom = deps(regex.extractPackageFile(workflow, workflowPath, manager));
		assert.deepEqual(
			custom
				.map(({ depName, currentValue, datasource, depType }) => [depName, currentValue, datasource, depType])
				.sort(),
			[
				['actions/checkout', 'v7', 'github-tags', 'action'],
				['owner/ci', 'v1', 'github-tags', 'workflow'],
				['owner/test', 'v1.2.3', 'github-tags', 'action'],
				['owner/tools', 'main', 'github-digest', 'action'],
			],
		);
		assert.equal(custom.find((item) => item.depName === 'owner/test').currentDigest, sha);
		const builtin = deps(await githubActions.extractPackageFile(workflow, workflowPath));
		assert.ok(builtin.some((item) => item.depName === 'actions/setup-node'));
		assert.ok(custom.every((item) => !builtin.some((other) => item.depName === other.depName)));
	});

	it('updates a tag without changing an anchor with the same spelling', async () => {
		const [manager] = await config('actions-anchors');
		assert.equal(
			await rewrite(manager, workflow, workflowPath, regex, 0, { newValue: 'v8' }),
			workflow.replace('actions/checkout@v7', 'actions/checkout@v8'),
		);
	});

	it('updates a SHA pin and its version hint without changing quotes or comments', async () => {
		const [manager] = await config('actions-anchors');
		assert.equal(
			await rewrite(manager, workflow, workflowPath, regex, 2, { newValue: 'v1.2.4', newDigest: newSha }),
			workflow.replace(`@${sha}' # v1.2.3`, `@${newSha}' # v1.2.4`),
		);
	});

	it('pins a branch digest while retaining the quoted scalar and the action subpath', async () => {
		const [manager] = await config('actions-anchors');
		assert.equal(
			await rewrite(manager, workflow, workflowPath, regex, 1, { newValue: 'main', newDigest: newSha }),
			workflow.replace('nested/action@main"', `nested/action@${newSha}" # main`),
		);
	});

	for (const ref of ['release!prod', 'release#prod']) {
		it(`pins and refreshes the complete ref ${ref} in every YAML quoting style`, async () => {
			const [manager] = await config('actions-anchors');
			for (const quote of ['', "'", '"']) {
				const declaration = `- uses: &branch ${quote}owner/repo@${ref}${quote}`;
				const content = `${declaration} # keep this note\r\n- uses: *branch\r\n`;
				const [dep] = deps(regex.extractPackageFile(content, workflowPath, manager));
				assert.equal(dep.currentValue, ref);
				const pinned = await rewrite(manager, content, workflowPath, regex, 0, { newDigest: sha });
				const pinnedDeclaration = `- uses: &branch ${quote}owner/repo@${sha}${quote} # ${ref}`;
				assert.equal(pinned, content.replace(declaration, pinnedDeclaration));
				const [pin] = deps(regex.extractPackageFile(pinned, workflowPath, manager));
				assert.equal(pin.currentValue, ref);
				assert.equal(pin.currentDigest, sha);
				assert.equal(
					await rewrite(manager, pinned, workflowPath, regex, 0, { newDigest: newSha }),
					pinned.replace(sha, newSha),
				);
				assert.equal(
					await rewrite(manager, content, workflowPath, regex, 0, { newValue: 'next' }),
					content.replace(ref, 'next'),
				);
			}
		});
	}

	it('skips a quoted scalar when only a prefix looks like a supported action ref', async () => {
		const [manager] = await config('actions-anchors');
		const content = `- uses: &quoted "owner/repo@release # inside quotes"`;
		assert.deepEqual(deps(regex.extractPackageFile(content, workflowPath, manager)), []);
	});
});

it('tracks npm and WASM dprint plugins but never updates existing checksum suffixes', async () => {
	const managers = await config('dprint-plugins');
	const content = JSON.stringify({
		plugins: [
			'npm:@dprint/biome@0.16.1',
			'npm:unscoped@1.2.3',
			'npm:@dprint/json@0.28.3@' + sha,
			'https://plugins.dprint.dev/kjanat/svg-v0.4.1.wasm',
			'https://plugins.dprint.dev/kjanat/tombi-0.2.1.wasm@' + sha,
		],
	});
	const found = managers.flatMap((manager) => deps(regex.extractPackageFile(content, 'dprint.json', manager)));
	assert.deepEqual(
		found.map(({ depName, currentValue }) => [depName, currentValue]),
		[
			['@dprint/biome', '0.16.1'],
			['unscoped', '1.2.3'],
			['kjanat/dprint-plugin-svg', '0.4.1'],
		],
	);
});

it('discovers npm and WASM plugin updates in kprint TOML configs', async () => {
	const managers = await config('dprint-plugins');
	const content = [
		'plugins = [',
		'  "https://plugins.dprint.dev/kjanat/pwsh-0.2.0.wasm",',
		'  "npm:@dprint/typescript@0.101.0",',
		'  "npm:dprint-plugin-markup@0.28.0",',
		']',
		'[exec]',
		'playWithFire = true',
		'',
	].join('\n');
	const matching = (path) => managers.filter((manager) =>
		manager.managerFilePatterns.some((pattern) => matchRegexOrGlob(path, pattern))
	);

	for (const path of [
		'kprint.toml',
		'.kprint.toml',
		'website/.config/kprint.toml',
		'configs/kprint.ci.toml',
		'.config/dprint.toml',
	]) {
		const found = matching(path).flatMap((manager) => deps(regex.extractPackageFile(content, path, manager)));
		assert.deepEqual(found.map(({ depName, currentValue }) => [depName, currentValue]), [
			['@dprint/typescript', '0.101.0'],
			['dprint-plugin-markup', '0.28.0'],
			['kjanat/dprint-plugin-pwsh', '0.2.0'],
		]);
	}
	assert.deepEqual(matching('Cargo.toml'), []);
	assert.deepEqual(matching('kprint.schema.json'), []);
	const npm = matching('kprint.toml').find((manager) => manager.datasourceTemplate === 'npm');
	assert.ok(npm);
	assert.equal(
		await rewrite(npm, content, 'kprint.toml', regex, 0, { newValue: '0.102.0' }),
		content.replace('@0.101.0', '@0.102.0'),
	);
});

it('tracks the upstream WASM URLs used by OpenAuth without touching checksummed plugins', async () => {
	const managers = await config('dprint-plugins');
	const path = '.dprint.jsonc';
	const plugins = [
		'https://plugins.dprint.dev/json-0.23.0.wasm',
		'https://plugins.dprint.dev/markdown-0.22.1.wasm',
		'https://plugins.dprint.dev/biome-0.13.2.wasm',
		'https://plugins.dprint.dev/sql-0.3.0.wasm',
		'https://plugins.dprint.dev/g-plane/malva-v0.16.0.wasm',
		'https://plugins.dprint.dev/g-plane/markup_fmt-v0.27.3.wasm',
		'https://plugins.dprint.dev/g-plane/pretty_yaml-v0.6.0.wasm',
		'https://plugins.dprint.dev/exec-0.7.3.json@' + sha,
		'https://plugins.dprint.dev/json-0.23.0.wasm@' + sha,
		'https://plugins.dprint.dev/g-plane/malva-v0.16.0.wasm@' + sha,
	];
	const content = JSON.stringify({ plugins });
	const found = managers.flatMap(manager => deps(regex.extractPackageFile(content, path, manager)));
	assert.deepEqual(found.map(dep => [dep.packageName, dep.currentValue]), [
		['@dprint/json', '0.23.0'],
		['@dprint/markdown', '0.22.1'],
		['@dprint/biome', '0.13.2'],
		['@dprint/sql', '0.3.0'],
		['dprint-plugin-malva', '0.16.0'],
		['dprint-plugin-markup', '0.27.3'],
		['dprint-plugin-yaml', '0.6.0'],
	]);
	assert.ok(found.every(dep => dep.datasource === 'custom.dprint-wasm-latest'));
	const malva = managers.find(manager => manager.depNameTemplate === 'g-plane/malva');
	assert.ok(malva);
	assert.equal(
		await rewrite(malva, content, path, regex, 0, { newValue: '0.16.2', autoReplaceGlobalMatch: true }),
		JSON.stringify({ plugins: plugins.map((url, index) => index === 4 ? url.replace('0.16.0', '0.16.2') : url) }),
	);
});

it('takes only the npm latest tag and retains its real publication time', async () => {
	const preset = JSON.parse(await readFile(new URL('../../configs/renovate/dprint-plugins.json', import.meta.url), 'utf8'));
	const { getExpression } = await load('util/jsonata.js');
	const transform = getExpression(preset.customDatasources['dprint-wasm-latest'].transformTemplates[0]);
	assert.ok(!(transform instanceof Error));
	const result = await transform.evaluate({
		'dist-tags': { latest: '0.16.2', next: '0.17.0-beta.1' },
		time: { '0.16.1': '2026-11-09T00:00:00Z', '0.16.2': '2026-12-08T07:51:46.132Z' },
	});
	assert.deepEqual(result.releases.map(({ version, releaseTimestamp }) => [version, releaseTimestamp]), [
		['0.16.2', '2026-12-08T07:51:46.132Z'],
	]);
});

it('tracks annotated mise aliases without changing native detections', async () => {
	const [manager] = await config('mise-annotations');
	const content = [
		'[tools]',
		'node = "26"',
		'custom-kprint = "0.65.0" # renovate: datasource=github-tags depName=kjanat/kprint',
		'"custom-binaryen" = { version = "134.a", strip_components = 1 } # renovate: datasource=github-releases depName=WebAssembly/binaryen',
		'[tools.custom-kfmt]',
		'version = "0.65.0" # renovate: datasource=npm depName=@kjanat/fmt',
		'[tool_alias]',
		'custom-kprint = "github:kjanat/kprint"',
		'custom-binaryen = "github:WebAssembly/binaryen"',
		'custom-kfmt = "npm:@kjanat/fmt"',
		'',
	].join('\n');
	const custom = deps(regex.extractPackageFile(content, 'mise.toml', manager));
	assert.deepEqual(
		custom.map(({ depName, currentValue }) => [depName, currentValue]),
		[
			['kjanat/kprint', '0.65.0'],
			['WebAssembly/binaryen', '134.a'],
			['@kjanat/fmt', '0.65.0'],
		],
	);
	assert.deepEqual(
		deps(await mise.extractPackageFile(content, 'mise.toml', {}))
			.filter((item) => !item.skipReason)
			.map(({ depName }) => depName),
		['node'],
	);
});

it('rewrites only the annotated mise version with global replacement enabled', async () => {
	const [manager] = await config('mise-annotations');
	const annotation = '# renovate: datasource=npm depName=example';
	const fixtures = [
		[`tool-1 = "1" ${annotation}`, `tool-1 = "2" ${annotation}`],
		[
			`"tool-1" = { version = '1', option = '1' } ${annotation}-1`,
			`"tool-1" = { version = '2', option = '1' } ${annotation}-1`,
		],
		[`[tools.tool-1]\r\nversion = '1' ${annotation}`, `[tools.tool-1]\r\nversion = '2' ${annotation}`],
	];
	for (const [before, after] of fixtures) {
		const prefix = '[tools]\r\nother = "1"\r\n';
		assert.equal(
			await rewrite(manager, prefix + before, 'mise.toml', regex, 0, { newValue: '2', autoReplaceGlobalMatch: true }),
			prefix + after,
		);
	}
});

it('reads Bun catalog versions and npm aliases without touching regular dependencies', async () => {
	const [manager] = await config('bun-catalogs');
	const content = JSON.stringify(
		{
			dependencies: { pretty: 'catalog:', lib: '^2.0.0' },
			catalog: { pretty: 'npm:@example/pretty@^1.0.0', plain: '3.2.1' },
		},
		null,
		'\t',
	);
	const found = deps(await jsonata.extractPackageFile(content, 'package.json', manager));
	assert.deepEqual(
		found.map(({ depName, packageName, currentValue }) => [depName, packageName, currentValue]),
		[
			['pretty', '@example/pretty', '^1.0.0'],
			['plain', 'plain', '3.2.1'],
		],
	);
	assert.equal(
		await rewrite(manager, content, 'package.json', jsonata, 0, { newValue: '^1.1.0' }),
		content.replace('npm:@example/pretty@^1.0.0', 'npm:@example/pretty@^1.1.0'),
	);
});

it('updates each root npm catalog entry once alongside the native Bun manager', async () => {
	const preset = JSON.parse(await readFile(new URL('../../configs/renovate/bun-catalogs.json', import.meta.url), 'utf8'));
	const [manager] = preset.customManagers;
	const bun = await load('modules/manager/bun/index.js');
	const { applyPackageRules } = await load('util/package-rules/index.js');
	const content = JSON.stringify({
		packageManager: 'bun@1.3.0',
		catalog: { tool: '^1.0.0' },
		catalogs: { testing: { tool: '^2.0.0' } },
		devDependencies: { tool: 'catalog:', independent: '^3.0.0' },
	});
	await writeFile(join(localDir, 'package.json'), content);
	await writeFile(join(localDir, 'bun.lock'), '{}');
	const native = await bun.extractAllPackageFiles({}, ['package.json', 'bun.lock']);
	assert.equal(native.length, 1);
	const custom = await jsonata.extractPackageFile(content, 'package.json', manager);
	const apply = (dep, manager, packageFile = 'package.json') =>
		applyPackageRules({ ...preset, ...dep, manager, packageFile });
	const entries = await Promise.all([
		...native[0].deps.map((dep) => apply(dep, 'bun')),
		...custom.deps.map((dep) => apply(dep, 'custom.jsonata')),
	]);
	assert.deepEqual(
		entries.filter((dep) => dep.enabled !== false && dep.depName === 'tool' && ['^1.0.0', '^2.0.0'].includes(dep.currentValue))
			.map(({ depType, currentValue }) => [depType, currentValue]),
		[['bun.catalog', '^1.0.0'], ['bun.catalog', '^2.0.0']],
	);
	assert.notEqual(entries.find((dep) => dep.depName === 'independent').enabled, false);
	assert.notEqual(
		(await apply({ depType: 'bun.catalog.default', datasource: 'npm' }, 'bun', 'nested/package.json')).enabled,
		false,
	);
});

it('routes equally named and versioned dependencies to their exact Bun catalog', async () => {
	const [manager] = await config('bun-catalogs');
	const document = {
		dependencies: { lib: '^1.0.0', pretty: 'npm:@example/pretty@^1.0.0', ref: 'catalog:testing' },
		catalog: { lib: '^1.0.0', ref: 'catalog:testing', none: '' },
		catalogs: {
			cloudflare: { lib: '^1.0.0', pretty: 'npm:@example/pretty@^1.0.0' },
			worker: { lib: '^1.0.0', pretty: 'npm:@example/pretty@^1.0.0' },
		},
		workspaces: {
			packages: ['packages/*'],
			catalog: { workspaceLib: '^1.0.0' },
			catalogs: { examples: { lib: '^1.0.0', invalid: 'npm:@example/pretty@catalog:testing' } },
		},
	};
	const asText = (value) => JSON.stringify(value, null, '\t') + '\n';
	const content = asText(document);
	const found = deps(await jsonata.extractPackageFile(content, 'package.json', manager));
	assert.deepEqual(
		found.map(({ depName, packageName, currentValue }) => [depName, packageName, currentValue]),
		[
			['lib', 'lib', '^1.0.0'],
			['lib', 'lib', '^1.0.0'],
			['pretty', '@example/pretty', '^1.0.0'],
			['lib', 'lib', '^1.0.0'],
			['pretty', '@example/pretty', '^1.0.0'],
			['workspaceLib', 'workspaceLib', '^1.0.0'],
			['lib', 'lib', '^1.0.0'],
		],
	);
	for (const [index, path] of [
		[0, ['catalog', 'lib']],
		[1, ['catalogs', 'cloudflare', 'lib']],
		[2, ['catalogs', 'cloudflare', 'pretty']],
		[3, ['catalogs', 'worker', 'lib']],
		[4, ['catalogs', 'worker', 'pretty']],
		[5, ['workspaces', 'catalog', 'workspaceLib']],
		[6, ['workspaces', 'catalogs', 'examples', 'lib']],
	]) {
		const expected = structuredClone(document);
		const leaf = path.at(-1);
		const parent = path.slice(0, -1).reduce((value, key) => value[key], expected);
		parent[leaf] = parent[leaf].replace('^1.0.0', '^1.1.0');
		assert.equal(
			await rewrite(manager, content, 'package.json', jsonata, index, { newValue: '^1.1.0' }),
			asText(expected),
			path.join('.'),
		);
	}
});

it('extracts only tool-table versions and preserves options preceding version', async () => {
	const [manager] = await config('mise-annotations');
	const tag = '# renovate: datasource=npm depName=tool';
	const actual = `thing = { os = ["test-1", "linux"], note = "version = '1', #", version = '1', x = 1 } ${tag}`;
	for (const quote of ["'''", '"""']) {
		const text = [
			'[tasks.demo]',
			`run = ${quote}`,
			'[tools]',
			actual,
			quote,
			'[tools]',
			`description = ${quote}`,
			actual,
			quote,
			actual,
			'[tools.other]',
			`os = "1" ${tag}`,
			`version = "1" ${tag}`,
			'[env]',
			`unrelated = "1" ${tag}`,
		].join('\n');
		const result = deps(regex.extractPackageFile(text, 'mise.toml', manager));
		assert.equal(result.length, 2);
		const updated = await rewrite(manager, text, 'mise.toml', regex, 0, {
			newValue: '2',
			autoReplaceGlobalMatch: true,
		});
		const offset = text.lastIndexOf(actual);
		assert.equal(updated, text.slice(0, offset) + text.slice(offset).replace(", version = '1'", ", version = '2'"));
	}
});

it('ships the generated mise annotation matcher', async () => {
	const { buildMiseAnnotations } = await import('../../scripts/renovate-mise-annotations.mjs');
	const published = await readFile(new URL('../../configs/renovate/mise-annotations.json', import.meta.url), 'utf8');
	assert.deepEqual(JSON.parse(published), buildMiseAnnotations());
});
