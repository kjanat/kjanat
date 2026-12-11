// Regenerate configs/renovate/mise-annotations.json with this script.
import { writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

export function buildMiseAnnotations() {
	const r = String.raw;
	const space = r`[ \t]*`;
	const end = r`(?:\r?\n|$)`;
	const comment = r`#[^\r\n]*`;
	const string = r`"(?:\\[^\r\n]|[^"\\\r\n])*"|'[^'\r\n]*'`;
	const multiline = r`"""(?:\\[\s\S]|[^\\])*?"{3,5}|'''[\s\S]*?'{3,5}`;
	const token = `(?:${multiline}|${string}|${comment})`;

	// Flat arrays and inline options may contain quoted commas, hashes and
	// text resembling "version =". Consume those strings as whole tokens.
	const key = r`[\w-]+|"[\w-]+"|'[\w-]+'`;
	const atom = `(?:${string}|[\\w.+:-]+)`;
	const array = `\\[${space}(?:${atom}${space}(?:,${space}${atom}${space})*,?${space})?\\]`;
	const field = `(?:${key})${space}=${space}(?:${array}|${atom})`;
	const table = `\\{${space}(?:${field}${space}(?:,${space}${field}${space})*,?${space})?\\}`;

	// Only extend a tools section over complete supported assignments. Stop
	// at an unsupported value instead of reading its continuation as a tool.
	// Outside the section, consume TOML strings/comments before looking for headers.
	const assignment = `(?:${key})${space}=${space}(?:${multiline}|${atom}|${array}|${table})${space}`;
	const bodyLine = `${space}(?:${assignment})?(?:${comment})?${end}`;
	const header = r`\[tools(?:\.(?<subtool>[\w-]+))?\]`;
	const section = `${header}${space}(?:${comment})?${end}(?:${bodyLine})*`;

	const inline = `\\{${space}(?:${field}${space},${space})*?version${space}=${space}`;
	const lhs = r`["']?(?<key>[\w-]+)["']?[ \t]*=[ \t]*`;
	const prefix = `${lhs}(?:${inline})?["']`;
	const version = r`(?<currentValue>[^"'\\\r\n]+)`;
	const tail = `(?:${space}(?:,${space}${field}${space})*,?${space}\\})?`;
	const annotation = r`#[ \t]+renovate:[ \t]+datasource=(?<datasource>\S+)[ \t]+depName=(?<depName>\S+)`;

	return {
		customManagers: [
			{
				customType: 'regex',
				description: 'Track annotated version declarations in root mise.toml tool tables',
				managerFilePatterns: [r`/^mise\.toml$/`],
				matchStringsStrategy: 'recursive',
				matchStrings: [
					`${section}|${token}`,
					r`^\[tools(?:\.|\])[\s\S]*$`,
					`(?:^|\\r?\\n)${space}${prefix}${version}["']${tail}${space}${annotation}|${token}`,
					`^\\s*${prefix}${version}`,
				],
				datasourceTemplate:
					'{{#if subtool}}{{#if (equals key "version")}}{{{datasource}}}{{/if}}{{else}}{{{datasource}}}{{/if}}',
				extractVersionTemplate: '^(?:v|version_)?(?<version>.+)$',
				depTypeTemplate: 'mise-tool',
				autoReplaceStringTemplate: r`{{{replace "[^\"']+$" "" replaceString}}}{{{newValue}}}`,
			},
		],
		packageRules: [
			{
				description: 'Review dependency renames and their mise aliases together',
				matchManagers: ['custom.regex'],
				matchDepTypes: ['mise-tool'],
				matchUpdateTypes: ['replacement'],
				enabled: false,
			},
		],
	};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	await writeFile(
		new URL('../configs/renovate/mise-annotations.json', import.meta.url),
		JSON.stringify(buildMiseAnnotations(), null, '\t') + '\n',
	);
}
