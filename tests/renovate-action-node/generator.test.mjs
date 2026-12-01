import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildPreset, fetchReleasedRuntime, presetMajor, presetUrl } from '../../scripts/renovate-action-node.mjs';

const source = await readFile(new URL('./fixtures/ActionManifestManager.cs', import.meta.url), 'utf8');

function releasedRunner({ prerelease = false, missingAsset, missingRuntime, sha = 'a'.repeat(40) } = {}) {
	const tag = 'v2.338.2';
	const targets = {
		'linux-x64': 'linux-x64',
		'linux-arm64': 'linux-arm64',
		'osx-x64': 'darwin-x64',
		'osx-arm64': 'darwin-arm64',
		'win-x64': null,
		'win-arm64': null,
	};
	const assets = Object.entries(targets).map(([platform, archive]) => ({
		name: `actions-runner-${platform}-${tag.slice(1)}.${archive ? 'tar.gz' : 'zip'}`,
		state: platform === missingAsset ? 'new' : 'uploaded',
	}));
	const externals = ['NODE24_VERSION="24.22.1"'];
	for (const [platform, archive] of Object.entries(targets)) {
		externals.push(`if [[ "$PACKAGERUNTIME" == "${platform}" ]]; then`);
		if (platform !== missingRuntime) {
			const download = archive
				? `node-v\${NODE24_VERSION}-${archive}.tar.gz" node24 fix_nested_dir`
				: '$PACKAGERUNTIME/node.exe" node24/bin';
			externals.push(`    acquireExternalTool "$NODE_URL/v\${NODE24_VERSION}/${download}`);
		}
		externals.push('fi');
	}
	const responses = new Map([
		[
			'https://api.github.com/repos/actions/runner/releases/latest',
			Response.json({ tag_name: tag, draft: false, prerelease, assets }),
		],
		[`https://api.github.com/repos/actions/runner/commits/${tag}`, Response.json({ sha })],
		[
			`https://raw.githubusercontent.com/actions/runner/${sha}/src/Runner.Worker/ActionManifestManager.cs`,
			new Response(source),
		],
		[
			`https://raw.githubusercontent.com/actions/runner/${sha}/src/Misc/externals.sh`,
			new Response(externals.join('\n')),
		],
	]);
	const request = async (url, init) => {
		assert.ok(responses.has(url), `Unexpected runner source request: ${url}`);
		request.headers.set(url, init?.headers ?? {});
		const response = responses.get(url);
		responses.delete(url);
		return response;
	};
	request.headers = new Map();
	return request;
}

test('selects the runtime bundled by the released runner using one immutable commit', async () => {
	assert.deepEqual(await fetchReleasedRuntime(releasedRunner()), {
		tag: 'v2.338.2',
		sha: 'a'.repeat(40),
		major: 24,
		version: '24.22.1',
	});
});

test('authenticates GitHub API requests only when a token is given', async () => {
	const anonymous = releasedRunner();
	await fetchReleasedRuntime(anonymous);
	const authenticated = releasedRunner();
	await fetchReleasedRuntime(authenticated, 'test-token');
	for (const [url, headers] of anonymous.headers) {
		assert.equal(headers.authorization, undefined, url);
	}
	for (const [url, headers] of authenticated.headers) {
		const api = url.startsWith('https://api.github.com/');
		assert.equal(headers.authorization, api ? 'Bearer test-token' : undefined, url);
		assert.equal(headers.accept, api ? 'application/vnd.github+json' : undefined, url);
	}
	assert.equal(authenticated.headers.size, 4);
});

test('reads the current major from every grouped rule and rejects disagreement', () => {
	assert.equal(presetMajor(buildPreset(24)), 24);
	const reordered = buildPreset(26);
	reordered.packageRules.reverse();
	assert.equal(presetMajor(reordered), 26);
	const mixed = buildPreset(24);
	mixed.packageRules[1] = buildPreset(26).packageRules[1];
	assert.throws(() => presetMajor(mixed), /found 24, 26/);
	assert.throws(() => presetMajor({ packageRules: [] }), /found none/);
});

test('rejects prereleases, incomplete release uploads and mismatched platform packaging', async () => {
	await assert.rejects(fetchReleasedRuntime(releasedRunner({ prerelease: true })), /stable Actions runner release/);
	await assert.rejects(
		fetchReleasedRuntime(releasedRunner({ missingAsset: 'win-arm64' })),
		/missing the uploaded runner asset.*win-arm64/,
	);
	await assert.rejects(
		fetchReleasedRuntime(releasedRunner({ missingRuntime: 'linux-arm64' })),
		/no matching runtime for linux-arm64/,
	);
	await assert.rejects(
		fetchReleasedRuntime(releasedRunner({ missingRuntime: 'win-x64' })),
		/no matching runtime for win-x64/,
	);
	await assert.rejects(fetchReleasedRuntime(releasedRunner({ sha: 'main' })), /Cannot resolve the commit/);
	await assert.rejects(
		fetchReleasedRuntime(async () => new Response(null, { status: 503 })),
		/HTTP 503/,
	);
});

test('the committed preset matches the generator, regardless of formatting', async () => {
	const preset = JSON.parse(await readFile(presetUrl, 'utf8'));
	assert.deepEqual(preset, buildPreset(presetMajor(preset)));
});

test('refresh and check preserve the previous preset on drift or an invalid source', async () => {
	const directory = await mkdtemp(join(tmpdir(), 'action-node-generator-'));
	try {
		await mkdir(join(directory, 'scripts'));
		await mkdir(join(directory, 'configs'));
		for (const file of ['renovate-action-node.mjs', 'runner-node-source.mjs']) {
			await copyFile(new URL(`../../scripts/${file}`, import.meta.url), join(directory, 'scripts', file));
		}
		const sourcePath = join(directory, 'runner.cs');
		const configPath = join(directory, 'configs', 'renovate-action-node.json');
		await writeFile(sourcePath, source);
		// Different indentation must not create a daily formatting-only PR.
		const original = `${JSON.stringify(buildPreset(24), null, 2)}\n`;
		await writeFile(configPath, original);
		const run = (...args) =>
			execFileSync(
				process.execPath,
				[join(directory, 'scripts', 'renovate-action-node.mjs'), '--source', sourcePath, ...args],
				{ encoding: 'utf8', stdio: 'pipe' },
			);
		assert.match(run('--check'), /preset is current/);
		assert.match(run(), /preset is current/);
		assert.equal(await readFile(configPath, 'utf8'), original);

		await writeFile(
			sourcePath,
			source.replace('"node24", StringComparison.OrdinalIgnoreCase', '"node26", StringComparison.OrdinalIgnoreCase'),
		);
		assert.throws(() => run('--check'), /Preset differs/);
		assert.equal(await readFile(configPath, 'utf8'), original);
		assert.match(run(), /Updated the preset.*26/);
		assert.deepEqual(JSON.parse(await readFile(configPath, 'utf8')), buildPreset(26));
		const updated = await readFile(configPath, 'utf8');

		await writeFile(sourcePath, source);
		assert.throws(() => run(), /Refusing to replace the current Node 26 preset with Node 24/);
		assert.equal(await readFile(configPath, 'utf8'), updated);

		await writeFile(sourcePath, 'The runner source no longer has the expected contract.');
		assert.throws(() => run(), /Cannot determine/);
		assert.equal(await readFile(configPath, 'utf8'), updated);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});
