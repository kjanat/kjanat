// This intentionally recognizes the runner's acceptance contract, not arbitrary C#.
// An upstream refactor must fail visibly instead of silently changing our major.

function fail(message) {
	throw new Error(`Cannot determine the Actions runner Node runtime: ${message}`);
}

function tokenize(source) {
	const tokens = [];
	const pairs = new Map();
	const blocks = [];
	const closes = { ')': '(', ']': '[', '}': '{' };

	function commentEnd(start) {
		if (source.startsWith('//', start)) {
			const end = source.indexOf('\n', start + 2);
			return end === -1 ? source.length : end + 1;
		}
		if (source.startsWith('/*', start)) {
			const end = source.indexOf('*/', start + 2);
			if (end === -1) fail('unterminated source comment');
			return end + 2;
		}
		return start;
	}

	function literal(start) {
		const prefix = /^(?:\$@|@\$|\$|@)?"|^'/.exec(source.slice(start))?.[0];
		if (!prefix) return null;
		const quote = prefix.at(-1);
		const verbatim = prefix.includes('@');
		const interpolated = prefix.includes('$');
		const contentStart = start + prefix.length;
		if (quote === '"' && !verbatim && source.startsWith('""', contentStart)) {
			fail('unsupported raw string literal; review the changed source');
		}
		let i = contentStart;
		while (i < source.length) {
			if (!verbatim && source[i] === '\\') {
				i += 2;
			} else if (source[i] === quote) {
				if (verbatim && source[i + 1] === quote) {
					i += 2;
					continue;
				}
				return {
					end: i + 1,
					value: quote === '"' && !interpolated ? source.slice(contentStart, i) : null,
				};
			} else if (interpolated && source[i] === '{') {
				if (source[i + 1] === '{') {
					i += 2;
					continue;
				}
				i = interpolationEnd(i + 1);
			} else {
				i++;
			}
		}
		fail('unterminated source string');
	}

	function interpolationEnd(start) {
		let depth = 1;
		let i = start;
		while (i < source.length) {
			const comment = commentEnd(i);
			if (comment !== i) {
				i = comment;
				continue;
			}
			const quoted = literal(i);
			if (quoted) {
				i = quoted.end;
				continue;
			}
			if (source[i] === '{') depth++;
			if (source[i] === '}' && --depth === 0) return i + 1;
			i++;
		}
		fail('unterminated interpolated expression');
	}

	for (let i = 0; i < source.length; ) {
		if (/\s/.test(source[i])) {
			i++;
			continue;
		}
		const comment = commentEnd(i);
		if (comment !== i) {
			i = comment;
			continue;
		}
		const quoted = literal(i);
		if (quoted) {
			tokens.push({ kind: 'literal', value: quoted.value });
			i = quoted.end;
			continue;
		}
		const identifier = /^[A-Za-z_][A-Za-z_0-9]*/.exec(source.slice(i))?.[0];
		const value = identifier ?? (source.startsWith('||', i) ? '||' : source[i]);
		const index = tokens.length;
		tokens.push({ kind: identifier ? 'identifier' : 'symbol', value });
		if ('([{'.includes(value)) blocks.push(index);
		if (Object.hasOwn(closes, value)) {
			const open = blocks.pop();
			if (tokens[open]?.value !== closes[value]) fail('unbalanced source delimiters');
			pairs.set(open, index);
		}
		i += value.length;
	}
	if (blocks.length) fail('unbalanced source delimiters');
	return { tokens, pairs };
}

function matches(tokens, start, sequence) {
	return sequence.every((value, offset) => tokens[start + offset]?.value === value);
}

function nodeCondition(tokens, pairs, start, end) {
	while (tokens[start]?.value === '(' && pairs.get(start) === end - 1) {
		start++;
		end--;
	}
	for (let i = start; i < end; i++) {
		if (tokens[i].value === '(') {
			i = pairs.get(i);
		} else if (tokens[i].value === '||') {
			const left = nodeCondition(tokens, pairs, start, i);
			const right = nodeCondition(tokens, pairs, i + 1, end);
			return left && right ? [...left, ...right] : null;
		}
	}
	const call = ['.', 'Equals', '(', 'usingToken', '.', 'Value', ','];
	if (
		!['string', 'String'].includes(tokens[start]?.value) ||
		!matches(tokens, start + 1, call) ||
		!matches(tokens, start + 9, [',', 'StringComparison', '.', 'OrdinalIgnoreCase', ')']) ||
		end !== start + 14
	)
		return null;
	const value = tokens[start + 8];
	const major = value?.kind === 'literal' && /^node([1-9][0-9]*)$/i.exec(value.value ?? '');
	if (!major) return null;
	const number = Number(major[1]);
	if (!Number.isSafeInteger(number)) fail('invalid Node major in acceptance condition');
	return [number];
}

function usesAcceptedNodeVersion(tokens, pairs, afterType) {
	const start = tokens[afterType]?.value === '(' ? pairs.get(afterType) + 1 : afterType;
	if (tokens[start]?.value !== '{') return false;
	const end = pairs.get(start);
	for (let i = start + 1; i < end; i++) {
		if (matches(tokens, i, ['NodeVersion', '='])) {
			return matches(tokens, i + 2, ['usingToken', '.', 'Value']) && (i + 5 === end || matches(tokens, i + 5, [',']));
		}
		if (pairs.has(i)) i = pairs.get(i);
	}
	return false;
}

export function parseRunnerNodeMajor(source) {
	if (typeof source !== 'string' || !source.trim()) fail('empty source');
	const { tokens, pairs } = tokenize(source);
	const methods = [];
	for (let i = 1; i < tokens.length; i++) {
		if (!matches(tokens, i - 1, ['ActionExecutionData', 'ConvertRuns', '('])) continue;
		const open = pairs.get(i + 1) + 1;
		if (tokens[open]?.value === '{') methods.push([open + 1, pairs.get(open)]);
	}
	if (methods.length !== 1) fail('expected exactly one ActionExecutionData ConvertRuns method');
	const [start, end] = methods[0];
	const nodeReturns = [];
	const branches = [];
	for (let i = start; i < end; i++) {
		if (matches(tokens, i, ['return', 'new', 'NodeJSActionExecutionData'])) {
			nodeReturns.push(i);
		}
		if (!matches(tokens, i, ['if', '('])) continue;
		const conditionEnd = pairs.get(i + 1);
		const bodyStart = conditionEnd + 1;
		if (tokens[bodyStart]?.value !== '{') continue;
		const majors = nodeCondition(tokens, pairs, i + 2, conditionEnd);
		if (majors) branches.push({ start: bodyStart, end: pairs.get(bodyStart), majors });
	}
	const candidates = new Set();
	for (const index of nodeReturns) {
		const branch = branches.findLast(({ start, end }) => start < index && index < end);
		if (!branch) fail('Node execution data returned outside a recognised Node runtime acceptance branch');
		if (!usesAcceptedNodeVersion(tokens, pairs, index + 3)) {
			fail('NodeJSActionExecutionData no longer uses the accepted runtime value');
		}
		candidates.add(branch);
	}
	if (candidates.size !== 1) fail('expected exactly one Node runtime acceptance branch in ConvertRuns');
	const [branch] = candidates;
	return Math.max(...branch.majors);
}
