import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

const renovateRoot = process.env.RENOVATE_PACKAGE_ROOT;
assert.ok(renovateRoot, 'Set RENOVATE_PACKAGE_ROOT to the installed Renovate package directory');
const loadRenovate = (path) => import(pathToFileURL(join(renovateRoot, 'dist', path)).href);
const preset = async (slug) =>
	JSON.parse(await readFile(new URL(`../../configs/renovate/${slug}.json`, import.meta.url), 'utf8'));

const { init } = await loadRenovate('logger/index.js');
await init();
const { applyPackageRules } = await loadRenovate('util/package-rules/index.js');

const wrangler = (await preset('wrangler')).packageRules;
const fixture = (packageName, extras = {}) => ({
	depName: packageName,
	packageName,
	manager: 'bun',
	datasource: 'npm',
	depType: 'devDependencies',
	updateType: 'patch',
	...extras,
});
const apply = (fixture, packageRules = wrangler) => applyPackageRules({ ...fixture, packageRules });

test('Wrangler, its runtime and first-party integrations form one routine update group', async () => {
	for (const [name, extras] of [
		['wrangler', {}],
		['miniflare', { manager: 'npm' }],
		['workerd', { updateType: 'minor' }],
		['@cloudflare/vite-plugin', {}],
		['@cloudflare/vitest-plugin', {}],
		['@cloudflare/vitest-pool-workers', {}],
		['@cloudflare/workers-types', { manager: 'bun', depName: 'workers-types', depType: 'bun.catalog.default' }],
	]) {
		const actual = await apply(fixture(name, { minimumReleaseAge: '48h', ...extras }));
		assert.equal(actual.groupSlug, 'cloudflare-workers', name);
		assert.equal(actual.rangeStrategy, undefined, name);
		assert.equal(actual.allowedVersions, undefined, name);
		assert.equal(actual.automerge, undefined, name);
		assert.equal(actual.timezone, 'Europe/Amsterdam', name);
		assert.deepEqual(actual.schedule, ['* 7-9 * * *'], name);
		assert.equal(actual.updateNotScheduled, true, name);
		assert.equal(actual.minimumReleaseAge, '48h', name);
	}
});

test('unsupported scopes, broader consumers, major, breaking and security updates stay independent', async () => {
	for (const dep of [
		fixture('wrangler', { updateType: 'major' }),
		fixture('wrangler', { isVulnerabilityAlert: true }),
		fixture('wrangler', { isBreaking: true }),
		fixture('wrangler', { updateType: 'pin' }),
		fixture('cloudflare/wrangler-action', { manager: 'github-actions', datasource: 'github-tags' }),
		fixture('wrangler', { manager: 'dockerfile', datasource: 'docker' }),
		fixture('compatibility_date', { manager: 'regex' }),
		fixture('@cloudflare/puppeteer'),
		fixture('sst'),
		fixture('astro'),
		fixture('@astrojs/cloudflare'),
		fixture('vite'),
		fixture('vitest'),
	]) {
		const actual = await apply(dep);
		assert.equal(actual.groupSlug, undefined, JSON.stringify(dep));
		assert.equal(actual.schedule, undefined, JSON.stringify(dep));
	}
});

test('a later Astro/Cloudflare preset can group Wrangler with that narrower combination', async () => {
	const astro = (await preset('astro-cloudflare')).packageRules;
	const combined = [...wrangler, ...astro];
	assert.equal((await apply(fixture('wrangler'), combined)).groupSlug, 'astro-cloudflare');
	assert.equal((await apply(fixture('@cloudflare/vite-plugin'), combined)).groupSlug, 'astro-cloudflare');
	assert.equal((await apply(fixture('workerd'), combined)).groupSlug, 'cloudflare-workers');
});
