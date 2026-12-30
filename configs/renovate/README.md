# Renovate presets

Use the GitHub-hosted presets directly from this repository. Renovate has
[deprecated npm-hosted presets](https://docs.renovatebot.com/config-presets/#npm-hosted-presets),
so these don't need a package or a separate release. The paths below resolve
after these files land on the default branch. For a test repo, append
`#<branch>` or `#<tag>` to an extends entry if you need a different ref.

For a new repository, start with the recommended bundle:

```json
{
  "extends": ["github>kjanat/kjanat//configs/renovate/nice"]
}
```

This repository uses `nice` itself. It discovers anchored GitHub Actions, annotated
mise tools and dprint/Kprint plugins. Renovate’s Bun manager handles catalogs. The bundle inherits
`github>kjanat/beepboop:actions` and applies the same rolling-`v1` policy to
anchored Beepboop actions. Existing refs stay as written.

Routine updates get a Monday window and a 24-hour cooldown. The weekly non-breaking
npm/Bun dev dependency batch can automerge after required checks pass. Majors need
dashboard approval. Security fixes are batched by datasource in a dedicated PR,
with a 30-minute release cooldown; they bypass the weekly window. Lockfile maintenance
runs on Monday mornings and release attachments require review.

Go, Node, Bun, pnpm and Python toolchains have their own groups. Numeric mise pins
retain their precision. TypeScript, Vite docs, WASM and Workers tooling use their
compatibility groups ahead of the general dev batch. Wrangler has a daily window.
Go library minor and patch updates share a PR. Renovate tidies the updated Go
module and local modules that depend on it.

Add `effect-tsgo` where the patcher owns TypeScript and Oxlint, `astro-cloudflare`
where Wrangler should move with Astro. The broader `automerge` preset also covers production dependencies.
The Actions Node runtime policy is for action authors.

If a repository already has a cadence or you only want selected features,
start with the base and add its opt-ins directly:

```json
{
  "$schema": "https://docs.renovatebot.com/renovate-schema.json",
  "extends": [
    "github>kjanat/kjanat//configs/renovate/base",
    "github>kjanat/kjanat//configs/renovate/mise-annotations",
    "github>kjanat/kjanat//configs/renovate/actions-anchors",
    "github>kjanat/beepboop:actions"
  ]
}
```

The base includes `config:recommended`, ignores the observed GitHub Actions
and autofix.ci Git authors and adds `dependencies` and, where applicable,
`dependencies: toolchain`. It leaves automerge and the general schedule alone. Wrangler has its own
creation window (see below). The base also imports `deno`, which bumps Deno
dependency ranges to avoid no-op lockfile updates.
Later presets and repository rules can refine earlier ones. Put general
grouping first and narrower compatibility or safety rules last.

## Extractors

| Preset             | What it reads                                                                                                                                                                                       |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `actions-anchors`  | Remote `uses: &anchor owner/repo@ref` declarations. Update the declaration, not `uses: *anchor`. Use the native manager for ordinary `uses:`. The template keeps refs in the consumer's pin policy. |
| `mise-annotations` | Explicit `# renovate: datasource=… depName=…` on versions in root `mise.toml`, including inline tables and `[tools.<name>]` versions. Keep the actual backend in `[tool_alias]`.                    |
| `dprint-plugins`   | npm and WASM plugins in dprint and Kprint configs. Checksummed references require a companion update and are not rewritten in isolation.                                                            |

Mise annotations apply in `[tools]` and on the `version` key of
`[tools.name]` for simple tool names. Use one line for the annotated
declaration. Flat inline options can precede or follow `version` and can
contain strings, numbers, booleans or flat arrays. Put annotated entries
before unsupported values (such as multiline arrays or nested inline tables)
or dotted keys in the same tool table.
Strings and comments in other tables are ignored. Handle a package rename
manually so its datasource annotation and local alias stay consistent.

With loose versioning and a numeric mise selector, `mise-precision` filters
the release list before selection: a `1.2` pin can take `1.3` even when
`1.3.4` exists. Explicit `allowedVersions` rules take precedence. With a
separate version constraint or another versioning scheme, the final precision
guard can suppress an update if the selected candidate adds or drops a component.

For a mise short name the native manager already recognizes, prefer not to
annotate it. If you need to override the source, restrict a repository rule
with `matchManagers: ["mise"]`, the file and the exact native dependency
name; disable only that one native entry. A shared preset cannot infer that
a TOML comment on one line supersedes a dependency extracted by another
manager. Likewise, remove overlapping local extractors when adopting a
preset and verify both enabled managers when upgrading Renovate.

The anchor matcher handles single-line declarations and skips commented-out
examples. It is not a YAML parser: don't use a bare YAML-looking `uses: &…`
line inside a workflow's block-scalar example, which the matcher cannot
distinguish from a declaration. A SHA without a version or branch hint is
left alone.

The anchor extractor uses `custom.regex`. The `nice` bundle covers both managers
for Beepboop actions. When composing `actions-anchors` on its own, apply any
action-specific pin rules to the anchor extractor as well.

The existing [Actions Node runtime policy](../renovate-action-node.md)
remains an independent preset. It consumes the runner-selected major, not
whatever Node release happens to be newest.

## Policy and grouping

| Preset                                                                  | What it changes                                                                                                                                                  |
| ----------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `weekly`                                                                | Opens routine PRs in a weekly Amsterdam window; keeps existing branches eligible for updates outside the window.                                                 |
| `cooldown`                                                              | Holds back fresh releases and suppresses an older passing candidate when Renovate reports a newer pending version in the same update bucket.                     |
| `weekly-devdeps`                                                        | Groups routine non-major `devDependencies` across the workspace, without turning on pinning or automerge.                                                        |
| `effect-tsgo`                                                           | Keeps TypeScript, Oxlint and `oxlint-tsgolint` under the tsgo patcher's compatibility policy, instead of bumping them independently.                             |
| `automerge`, `major-approval`, `lock-maintenance`, `security`           | Separate switches for workflows that need them. Review a repo's required checks before enabling automerge.                                                       |
| `mise-precision`                                                        | Keeps a numeric mise selector at the precision the maintainer chose.                                                                                             |
| `toolchain-node`, `toolchain-bun`, `toolchain-pnpm`, `toolchain-python` | Groups related declarations for one toolchain, without rewriting compatibility floors.                                                                           |
| `toolchain-go`                                                          | Raises the `go` directive in `go.mod` to the `.0` release of each new Go version, in one `go-release` branch with the toolchain. Groups toolchain patch updates. |
| `wrangler`                                                              | Batches routine Wrangler and first-party Workers tooling in the same daily window. Does not set a release age for peers.                                         |
| `astro-cloudflare`, `typescript-tooling`, `vite-docs`, `wasm-tooling`   | Compatibility groups narrower than a generic dependency batch.                                                                                                   |
| `fujo`                                                                  | Groups Cargo updates for `fujo` and `fujo-*` in one PR across release types. Included in `nice`.                                                                 |
| `gomod-workspaces`                                                      | Keeps Go module updates together and tidies affected modules.                                                                                                    |
| `release-assets`                                                        | Keeps automatic merge off for GitHub release-attachment updates. Load it after an automerge preset.                                                              |

To enable Renovate on an autodiscovered fork, set `"forkProcessing": "enabled"`
in that fork's root `renovate.json` or in the bot's global configuration.
Renovate checks this setting before loading presets.

With `base`, ordinary Wrangler PRs open between **07:00 and 10:00
Europe/Amsterdam** and can refresh outside that window. The base clears
Wrangler's release age. Extending just `cooldown` and `wrangler` keeps the
24-hour wait. The window controls when branches open, so the daily count can vary.
The `wrangler` preset included in `nice` groups non-breaking minor and patch updates of
Wrangler and its Workers peers in that daily window. Other peer updates follow
the repository schedule. For example, with `nice`, a major `workerd` update
uses the Monday window.
Load it before `astro-cloudflare` or a repository-specific SST group so the
narrower group keeps its name. Cloudflare runtime dates and GitHub Actions
refs are unaffected.

Scheduling and cooling down are independent. If the newest allowed candidate is
still aging, wait rather than open an outdated bump when Renovate supplies the
newer version in `pendingVersions`. This is not a global freshness guarantee:
other update buckets, incompatible releases and datasources without a usable
timestamp do not all present that metadata. Keep vulnerability-alert scheduling
and lockfile maintenance configurable, rather than inheriting the regular
maintenance cadence by accident.

The `security` preset uses one stable branch per datasource, including for a
single update, so additional fixes discovered while that PR is open join it.
The cooldown measures release age, not time since discovery of an advisory;
releases without timestamps remain eligible. Different datasources have
separate PRs, but related modules with different versions can share a PR.
Security batches require manual merge. Do not override the cooldown locally
unless necessary. Renovate cannot deduplicate PRs opened by Dependabot:
keep Dependabot alerts enabled, but disable its automated update PRs where
Renovate owns dependency updates.

A Bun catalog can serve both production and development dependencies. Renovate
cannot infer that every catalog entry is a dev dependency from the version
alone. To join catalog-based dev tools to the weekly PR, add an explicit
repository rule with `matchManagers: ["bun"]`, `matchDepTypes: ["/^bun\\.catalog\\./"]`,
known dev-only package names and
non-major updates, using `groupName: "Weekly dev dependencies"` and
`groupSlug: "weekly-dev-dependencies"`. Keep production or compatibility-sensitive
entries out of that list. Put `effect-tsgo` and specific compatibility groups
after the broad devdeps rule when they also apply.

## Generated release files

A generic preset can't know which file a particular repo generates. Keep the
generation workflow and asset paths local, and add its changes to the bump's
branch. For example, use the [dprint schema sync](https://github.com/kjanat/kjanat/pull/367)
for the shared configs, or the [cask manifest and sync workflow](https://github.com/kjanat/homebrew-tap/pull/26)
for release assets, manuals and completions in the tap. Check the combined diff
before enabling automatic merges for any of those releases.

## Validation

Use the same installed Renovate runtime as the existing Actions Node preset tests,
then run:

```sh
export RENOVATE_PACKAGE_ROOT=/path/to/node_modules/renovate
node --test tests/renovate-presets/*.test.mjs
node "$RENOVATE_PACKAGE_ROOT/dist/config-validator.js" --strict --no-global configs/renovate/*.json
```

The tests exercise extractors and effective policy with fixtures, without
opening PRs in consumer repos. Check the Dependency Dashboard on adoption to
confirm the hosted bot is running the expected Renovate build.
