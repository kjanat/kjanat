import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';

const renovateRoot = process.env.RENOVATE_PACKAGE_ROOT;
assert.ok(renovateRoot, 'Set RENOVATE_PACKAGE_ROOT to the installed Renovate package directory');
const loadRenovate = (path) => import(pathToFileURL(join(renovateRoot, 'dist', path)).href);

const { init } = await loadRenovate('logger/index.js');
await init();
const { GlobalConfig } = await loadRenovate('config/global.js');
const { extractPackageFile } = await loadRenovate('modules/manager/custom/jsonata/index.js');
const { doAutoReplace } = await loadRenovate('workers/repository/update/branch/auto-replace.js');
const { api: npmVersioning } = await loadRenovate('modules/versioning/npm/index.js');

const preset = JSON.parse(await readFile(new URL('../../configs/renovate-action-node.json', import.meta.url), 'utf8'));
const manager = preset.customManagers.find((config) => config.customType === 'jsonata' && config.fileFormat === 'yaml');
assert.ok(manager, 'Action runtime extraction must use the YAML JSONata manager');

// The .txt suffix keeps formatters from rewriting intentional YAML syntax.
const fixture = (name) => readFile(new URL(`./fixtures/actions/${name}.txt`, import.meta.url), 'utf8');

describe('action runtime YAML extraction and replacement', { concurrency: false }, () => {
	let localDir;
	before(async () => {
		localDir = await mkdtemp(join(tmpdir(), 'renovate-action-node-'));
		GlobalConfig.set({ localDir });
	});
	after(async () => {
		GlobalConfig.reset();
		await rm(localDir, { recursive: true, force: true });
	});

	for (const name of ['block', 'folded-pre-if', 'quoted-keys', 'flow-comma', 'misleading-values', 'mixed-case']) {
		it(`extracts ${name} and changes only the runtime value`, async () => {
			const content = await fixture(`${name}.yml`);
			const expected = await fixture(`${name}.expected.yml`);
			const extracted = await extractPackageFile(content, 'action.yml', manager);
			assert.equal(extracted?.deps.length, 1);
			const [dependency] = extracted.deps;
			assert.equal(dependency.currentValue, '20');

			// Use Renovate's real npm versioning and autoreplacer, including its
			// re-extraction check, instead of approximating either with RegExp.
			const newValue = npmVersioning.getNewValue({
				currentValue: dependency.currentValue,
				currentVersion: '20.0.0',
				newVersion: '24.2.0',
				rangeStrategy: 'replace',
			});
			assert.equal(newValue, '24');
			const result = await doAutoReplace(
				{
					...extracted,
					...dependency,
					manager: 'jsonata',
					packageFile: 'action.yml',
					depIndex: 0,
					newValue,
					autoReplaceGlobalMatch: false,
				},
				content,
				false,
			);
			assert.equal(result, expected);
			assert.equal(await readFile(join(localDir, 'action.yml'), 'utf8'), expected);
			const updated = await extractPackageFile(result, 'action.yml', manager);
			assert.equal(updated.deps[0].currentValue, '24');
		});
	}

	for (const name of ['composite', 'docker', 'no-runtime']) {
		it(`does not extract a Node runtime from ${name}`, async () => {
			const result = await extractPackageFile(await fixture(`${name}.yml`), 'action.yml', manager);
			assert.equal(result, null);
		});
	}

	it('preserves CRLF while updating a runtime', async () => {
		const content = (await fixture('folded-pre-if.yml')).replaceAll('\n', '\r\n');
		const expected = (await fixture('folded-pre-if.expected.yml')).replaceAll('\n', '\r\n');
		const extracted = await extractPackageFile(content, 'action.yaml', manager);
		const result = await doAutoReplace(
			{
				...extracted,
				...extracted.deps[0],
				manager: 'jsonata',
				packageFile: 'action.yaml',
				depIndex: 0,
				newValue: '24',
				autoReplaceGlobalMatch: false,
			},
			content,
			false,
		);
		assert.equal(result, expected);
	});
});
