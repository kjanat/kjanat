import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

const renovateRoot = process.env.RENOVATE_PACKAGE_ROOT;
assert.ok(renovateRoot, 'Set RENOVATE_PACKAGE_ROOT to the installed Renovate package directory');
const loadRenovate = (path) => import(pathToFileURL(join(renovateRoot, 'dist', path)).href);

const { init } = await loadRenovate('logger/index.js');
await init();
const { getConfig } = await loadRenovate('config/defaults.js');
const { mergeChildConfig } = await loadRenovate('config/utils.js');
const { api: npmVersioning } = await loadRenovate('modules/versioning/npm/index.js');
const { applyPackageRules } = await loadRenovate('util/package-rules/index.js');
const { filterInternalChecks } = await loadRenovate('workers/repository/process/lookup/filter-checks.js');
const { isScheduledNow } = await loadRenovate('workers/repository/update/branch/schedule.js');
const { flattenUpdates } = await loadRenovate('workers/repository/updates/flatten.js');

const preset = async (slug) =>
	JSON.parse(await readFile(new URL(`../../configs/renovate/${slug}.json`, import.meta.url), 'utf8'));

const [base, devdeps, weekly, cooldown, effect, automerge, locks, majors, security] = await Promise.all(
	[
		'base',
		'weekly-devdeps',
		'weekly',
		'cooldown',
		'effect-tsgo',
		'automerge',
		'lock-maintenance',
		'major-approval',
		'security',
	].map(preset),
);

const combine = (...configs) => configs.reduce(mergeChildConfig, {});
const fixture = (name, overrides = {}) => ({
	depName: name,
	packageName: name,
	datasource: 'npm',
	manager: 'bun',
	depType: 'devDependencies',
	updateType: 'minor',
	...overrides,
});
const apply = (input, ...configs) => applyPackageRules(combine(...configs, input));

test('base ignores only the known automation signatures and adds labels', async () => {
	assert.deepEqual(base.gitIgnoredAuthors, [
		'41898282+github-actions[bot]@users.noreply.github.com',
		'github-actions[bot]@users.noreply.github.com',
		'114827586+autofix-ci[bot]@users.noreply.github.com',
	]);
	assert.deepEqual((await apply(fixture('eslint', { addLabels: ['repo-specific'] }), base)).addLabels, [
		'dependencies',
		'repo-specific',
		'dependencies: toolchain',
	]);
	assert.deepEqual(
		(await apply(fixture('custom-tool', { manager: 'custom.regex', depType: 'mise-tool' }), base)).addLabels,
		['dependencies', 'dependencies: toolchain'],
	);
	assert.deepEqual((await apply(fixture('zod'), base)).addLabels, ['dependencies']);
	assert.equal((await apply(fixture('eslint'), base)).automerge, undefined);
});

test('one dev batch across npm/Bun, without majors, runtime, ambiguous catalogs or specialized tools', async () => {
	for (const manager of ['bun', 'npm']) {
		const result = await apply(fixture('vitest', { manager }), base, devdeps);
		assert.equal(result.groupSlug, 'weekly-dev-dependencies');
		assert.equal(result.automerge, undefined);
		assert.equal(result.rangeStrategy, undefined);
	}
	for (const input of [
		fixture('zod', { depType: 'dependencies' }),
		fixture('vitest', { manager: 'custom.jsonata', depType: 'bun.catalog' }),
		fixture('vitest', { updateType: 'major' }),
		fixture('vitest', { isVulnerabilityAlert: true }),
		fixture('vitest', { isBreaking: true }),
		fixture('typescript'),
		fixture('wrangler'),
	]) {
		assert.equal((await apply(input, devdeps)).groupName, undefined, JSON.stringify(input));
	}
});

test('Effect tsgo owns its patched tool versions but ordinary Effect apps are unaffected', async () => {
	for (const name of ['typescript', 'oxlint', 'oxlint-tsgolint']) {
		assert.equal((await apply(fixture(name), devdeps, effect)).enabled, false);
		assert.notEqual((await apply(fixture(name, { isVulnerabilityAlert: true }), effect)).enabled, false);
	}
	for (const name of ['effect', '@effect/platform']) {
		assert.equal((await apply(fixture(name), effect)).enabled, undefined);
	}
	const tsgo = await apply(fixture('@effect/tsgo'), devdeps, cooldown, effect);
	assert.equal(tsgo.groupName, undefined);
	assert.equal(tsgo.minimumReleaseAge, '7 days');
	assert.equal(tsgo.allowedVersions, '!/-dev\\./');
	assert.equal(tsgo.rangeStrategy, undefined);
	assert.equal((await apply(fixture('@effect/tsgo', { pendingVersions: ['1.2.0'] }), cooldown, effect)).enabled, false);
});

test('cadence, major approval, lock maintenance, and automerge remain independent', async (t) => {
	// Monday 00:01 in Amsterdam in winter; UTC is still Sunday.
	t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-13T23:01:00Z') });
	assert.equal(isScheduledNow(weekly), true);
	t.mock.timers.setTime(Date.parse('2026-12-15T00:01:00Z'));
	assert.equal(isScheduledNow(weekly), false);
	assert.equal(isScheduledNow(security.vulnerabilityAlerts), true);
	assert.equal(weekly.updateNotScheduled, true);
	assert.equal(weekly.minimumReleaseAge, undefined);
	assert.equal(cooldown.schedule, undefined);
	assert.equal(cooldown.minimumReleaseAge, '24 hours');
	assert.equal(locks.lockFileMaintenance.automerge, false);
	assert.equal(locks.automerge, undefined);
	assert.equal(
		(await apply(fixture('vitest', { updateType: 'major' }), automerge, majors)).dependencyDashboardApproval,
		true,
	);
	assert.equal((await apply(fixture('vitest'), automerge, majors)).automerge, true);
	assert.equal(
		(await apply(fixture('vitest', { isVulnerabilityAlert: true }), automerge, majors)).automerge,
		undefined,
	);
});

test('Renovate does not flatten a superseded bump even if it is old enough for the window', async (t) => {
	t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-13T23:05:00Z') });
	const config = combine(getConfig(), base, devdeps, weekly, cooldown, automerge, majors, security, {
		semanticCommits: 'disabled',
	});
	const name = 'example-dev-tool';
	const currentVersion = '1.0.0';
	const dep = fixture(name, { currentValue: currentVersion, currentVersion });
	const releases = [
		{ version: '1.1.0', releaseTimestamp: '2026-12-11T00:00:00Z' },
		{ version: '1.2.0', releaseTimestamp: '2026-12-13T22:00:00Z' },
	];
	const check = (entries, extra = {}) =>
		filterInternalChecks(combine(config, dep, extra), npmVersioning, 'non-major', entries.slice());
	const flatten = (newVersion, pending, extra = {}) =>
		flattenUpdates(config, {
			bun: [
				{
					packageFile: 'package.json',
					deps: [
						{
							...dep,
							updates: [{ updateType: 'minor', newVersion, newValue: newVersion, pendingVersions: pending, ...extra }],
						},
					],
				},
			],
		});

	const initial = await check(releases);
	assert.equal(initial.release?.version, '1.1.0');
	assert.deepEqual(
		initial.pendingReleases.map(({ version }) => version),
		['1.2.0'],
	);
	assert.deepEqual(
		await flatten(
			initial.release.version,
			initial.pendingReleases.map(({ version }) => version),
		),
		[],
	);
	const fresh = await check(releases.slice(1));
	assert.equal(fresh.pendingChecks, true);

	// At the next open window the newest passing release, not the queued old
	// candidate, is the one Renovate can flatten and propose.
	t.mock.timers.setTime(Date.parse('2026-12-20T23:05:00Z'));
	const aged = await check(releases);
	assert.equal(aged.release?.version, '1.2.0');
	assert.equal(aged.pendingChecks, false);
	const [proposal] = await flatten(aged.release.version, []);
	assert.equal(proposal.newVersion, '1.2.0');
	assert.equal(proposal.groupSlug, 'weekly-dev-dependencies');
	assert.equal(proposal.automerge, true);
	assert.deepEqual(proposal.addLabels, ['dependencies']);

	// Renovate merges the vulnerability-alert config before lookup. Test
	// that it overrides the calendar/cooldown and survives flattening.
	t.mock.timers.setTime(Date.parse('2026-12-13T22:05:00Z'));
	const urgent = { ...config.vulnerabilityAlerts, isVulnerabilityAlert: true };
	assert.equal(isScheduledNow(combine(config, urgent)), true);
	const fixed = await check(releases, urgent);
	assert.equal(fixed.release?.version, '1.2.0');
	const [alert] = await flatten(fixed.release.version, ['1.3.0'], urgent);
	assert.equal(alert.newVersion, '1.2.0');
	assert.equal(alert.groupName, null);
	assert.equal(alert.automerge, false);
	assert.deepEqual(alert.addLabels, ['dependencies', 'security']);
});

test('Wrangler gets a daily creation window but no age gate, even with weekly and cooldown', async (t) => {
	// Tuesday 07:10 in Amsterdam: the weekly window is closed but Wrangler's is open.
	t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-15T06:10:00Z') });
	const config = combine(getConfig(), base, weekly, cooldown, devdeps, security, { semanticCommits: 'disabled' });
	const installed = '4.0.0';
	const dep = fixture('wrangler', { currentValue: installed, currentVersion: installed });
	const wrangler = await applyPackageRules(combine(config, dep));
	assert.equal(wrangler.minimumReleaseAge, null);
	assert.equal(wrangler.updateNotScheduled, true);
	assert.equal(isScheduledNow(wrangler), true);
	const unrelated = await applyPackageRules(combine(config, fixture('@cloudflare/vite-plugin')));
	assert.equal(unrelated.minimumReleaseAge, '24 hours');
	assert.equal(isScheduledNow(unrelated), false);

	const releases = [
		{ version: '4.1.0', releaseTimestamp: '2026-12-15T05:30:00Z' },
		{ version: '4.2.0', releaseTimestamp: '2026-12-15T06:09:00Z' },
	];
	const result = await filterInternalChecks(wrangler, npmVersioning, 'non-major', releases);
	assert.equal(result.release?.version, '4.2.0');
	assert.equal(result.pendingChecks, false);
	assert.deepEqual(result.pendingReleases, []);

	t.mock.timers.setTime(Date.parse('2026-12-15T12:10:00Z'));
	assert.equal(isScheduledNow(wrangler), false);
	const updates = await flattenUpdates(config, {
		bun: [
			{
				packageFile: 'package.json',
				deps: [
					{
						...dep,
						updates: [
							{ updateType: 'minor', newVersion: '4.2.0', newValue: '4.2.0' },
							{
								...config.vulnerabilityAlerts,
								isVulnerabilityAlert: true,
								updateType: 'minor',
								newVersion: '4.2.0',
								newValue: '4.2.0',
							},
						],
					},
				],
			},
		],
	});
	assert.equal(updates.length, 2);
	const [ordinary, urgent] = updates;
	assert.equal(ordinary.minimumReleaseAge, null);
	assert.equal(ordinary.pendingChecks, undefined);
	assert.equal(ordinary.groupName, null);
	assert.equal(isScheduledNow(ordinary), false);
	assert.equal(urgent.minimumReleaseAge, null);
	assert.equal(isScheduledNow(urgent), true);
	assert.equal(urgent.automerge, false);
});

test('Wrangler waits for the newest pending release when its effective cooldown is enabled', async (t) => {
	t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-15T06:10:00Z') });
	const override = { packageRules: [{ matchPackageNames: ['wrangler'], minimumReleaseAge: '48 hours' }] };
	const defaults = { ...getConfig(), semanticCommits: 'disabled' };
	for (const config of [combine(defaults, cooldown), combine(defaults, base, cooldown, override)]) {
		const dep = fixture('wrangler', { currentValue: '4.0.0', currentVersion: '4.0.0' });
		const lookup = await apply(dep, config);
		const releases = [
			{ version: '4.1.0', releaseTimestamp: '2026-12-12T00:00:00Z' },
			{ version: '4.2.0', releaseTimestamp: '2026-12-15T06:09:00Z' },
		];
		const { release, pendingReleases } = await filterInternalChecks(lookup, npmVersioning, 'non-major', releases);
		assert.equal(release.version, '4.1.0');
		const pendingVersions = pendingReleases.map(({ version }) => version);
		assert.deepEqual(pendingVersions, ['4.2.0']);
		const update = { updateType: 'minor', newVersion: release.version, newValue: release.version, pendingVersions };
		const proposals = await flattenUpdates(config, {
			bun: [{ packageFile: 'package.json', deps: [{ ...dep, updates: [update] }] }],
		});
		assert.deepEqual(proposals, []);
	}
});
