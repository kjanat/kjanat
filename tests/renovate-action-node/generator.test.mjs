import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildPreset, presetUrl } from '../../scripts/renovate-action-node.mjs';

test('the committed preset matches the generator, regardless of formatting', async () => {
	const preset = JSON.parse(await readFile(presetUrl, 'utf8'));
	const major = Number(/^>=(\d+) </.exec(preset.packageRules[0].allowedVersions)?.[1]);
	assert.deepEqual(preset, buildPreset(major));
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
		const source = await readFile(new URL('./fixtures/ActionManifestManager.cs', import.meta.url), 'utf8');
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

		await writeFile(sourcePath, 'The runner source no longer has the expected contract.');
		assert.throws(() => run(), /Cannot determine/);
		assert.equal(await readFile(configPath, 'utf8'), updated);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});
