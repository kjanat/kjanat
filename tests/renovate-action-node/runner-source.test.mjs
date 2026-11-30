import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parseRunnerNodeMajor } from '../../scripts/runner-node-source.mjs';

const source = readFileSync(new URL('./fixtures/ActionManifestManager.cs', import.meta.url), 'utf8');
const node24 = 'string.Equals(usingToken.Value, "node24", StringComparison.OrdinalIgnoreCase)';
const node26 = 'string.Equals(usingToken.Value, "node26", StringComparison.OrdinalIgnoreCase)';

test('reads the runtime acceptance branch from the recorded runner source', () => {
	assert.equal(parseRunnerNodeMajor(source), 24);
});

test('a newly accepted runtime changes the selected major', () => {
	assert.equal(parseRunnerNodeMajor(source.replace(node24, `${node24} || ${node26}`)), 26);
});

test('source formatting, comments and redundant condition parentheses do not change the result', () => {
	const reformatted = source.replace(
		node24,
		'(String /* static alias */ . Equals (\n usingToken . Value ,\n "node24" ,\n StringComparison . OrdinalIgnoreCase ))',
	);
	assert.equal(parseRunnerNodeMajor(reformatted.replaceAll('\n', '\r\n')), 24);
});

test('ignores comparisons in other methods, comments and diagnostic strings', () => {
	const noise = `
		private bool Unrelated() {
			return string.Equals(usingToken.Value, "node999", StringComparison.OrdinalIgnoreCase);
		}
		// ${node26}
		/* ${node26} */
	`;
	assert.equal(parseRunnerNodeMajor(noise + source), 24);
});

test('ignores unrelated comparisons inside ConvertRuns', () => {
	const changed = source.replace(
		'var runsMapping = inputsToken.AssertMapping("runs");',
		`var runsMapping = inputsToken.AssertMapping("runs");
		if (${node26}) { Trace.Info("unrelated comparison"); }
		var example = "string.Equals(usingToken.Value, \\\"node999\\\", StringComparison.OrdinalIgnoreCase)";`,
	);
	assert.equal(parseRunnerNodeMajor(changed), 24);
});

test('ignores braces and nested quoted expressions in interpolated strings', () => {
	const changed = source.replace(
		'var runsMapping = inputsToken.AssertMapping("runs");',
		'var runsMapping = inputsToken.AssertMapping("runs");\n' +
			'Trace.Info($"{{fake block}} {string.Join(\"}\", values)}");\n' +
			'Trace.Info($@"{{fake block}} {Get(\"{\")} and ""quoted""");\n' +
			"var brace = '}';",
	);
	assert.equal(parseRunnerNodeMajor(changed), 24);
});

test('accepts doubled quotes in verbatim strings and identifies real raw strings', () => {
	const anchor = 'var runsMapping = inputsToken.AssertMapping("runs");';
	assert.equal(parseRunnerNodeMajor(source.replace(anchor, `${anchor}\nTrace.Info(@"""");`)), 24);
	assert.throws(
		() => parseRunnerNodeMajor(source.replace(anchor, `${anchor}\nTrace.Info("""raw""");`)),
		/unsupported raw string literal/,
	);
});

test('rejects a missing or changed acceptance contract', () => {
	assert.throws(() => parseRunnerNodeMajor(''), /empty source/);
	assert.throws(() => parseRunnerNodeMajor(null), /empty source/);
	assert.throws(
		() =>
			parseRunnerNodeMajor(
				source.replace('private ActionExecutionData ConvertRuns(', 'private ActionExecutionData ReadRuns('),
			),
		/ConvertRuns method/,
	);
	assert.throws(
		() => parseRunnerNodeMajor(source.replace('new NodeJSActionExecutionData()', 'new DifferentExecutionData()')),
		/acceptance branch/,
	);
	assert.throws(
		() => parseRunnerNodeMajor(source.replace('NodeVersion = usingToken.Value', 'NodeVersion = "node20"')),
		/accepted runtime value/,
	);
});

test('fails closed when the acceptance condition includes a new kind of check', () => {
	assert.throws(
		() => parseRunnerNodeMajor(source.replace(node24, `${node24} || IsNewNodeRuntime(usingToken)`)),
		/acceptance branch/,
	);
});

test('rejects an unrecognised sibling branch that returns Node execution data', () => {
	const composite = 'else if (string.Equals(usingToken.Value, "composite", StringComparison.OrdinalIgnoreCase))';
	const changed = source.replace(
		composite,
		`else if (StringComparer.OrdinalIgnoreCase.Equals(usingToken.Value, "node26"))
		{
			return new NodeJSActionExecutionData() { NodeVersion = usingToken.Value };
		}
		${composite}`,
	);
	assert.throws(() => parseRunnerNodeMajor(changed), /outside a recognised Node runtime acceptance branch/);
});

test('validates NodeVersion on the returned object rather than another object in the branch', () => {
	const changed = source
		.replace('NodeVersion = usingToken.Value', 'NodeVersion = "node20"')
		.replace(
			'return new NodeJSActionExecutionData()',
			'var diagnostic = new NodeJSActionExecutionData() { NodeVersion = usingToken.Value };\n' +
				'return new NodeJSActionExecutionData()',
		);
	assert.throws(() => parseRunnerNodeMajor(changed), /accepted runtime value/);
});

test('rejects ambiguous runtime acceptance branches', () => {
	const changed = source.replace(
		'var runsMapping = inputsToken.AssertMapping("runs");',
		`var runsMapping = inputsToken.AssertMapping("runs");
		if (${node26}) { return new NodeJSActionExecutionData() { NodeVersion = usingToken.Value }; }`,
	);
	assert.throws(() => parseRunnerNodeMajor(changed), /exactly one Node runtime acceptance branch/);
	assert.throws(() => parseRunnerNodeMajor(source + source), /exactly one ActionExecutionData ConvertRuns method/);
});

test('rejects truncated source instead of publishing an empty runtime list', () => {
	assert.throws(() => parseRunnerNodeMajor(source.slice(0, -30)), /unbalanced source delimiters/);
	assert.throws(() => parseRunnerNodeMajor(source + '/*'), /unterminated source comment/);
});
