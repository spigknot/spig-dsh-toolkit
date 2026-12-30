/**
 * Case-insensitive glob matching in time linear to the path, whatever the
 * pattern. A regular expression made from a pattern with many stars can take
 * minutes, and these searches run synchronously in the Host.
 *
 * Supports `*`, `?`, `**` and one level of `{a,b}` groups; anything else is literal.
 */
const MAX_ALTERNATIVES = 32;

function expandGroups(glob) {
	let done = [''];
	let rest = glob;
	for (;;) {
		const open = rest.indexOf('{');
		const close = open < 0 ? -1 : rest.indexOf('}', open);
		const options = close < 0 ? [] : rest.slice(open + 1, close).split(',');
		if (close < 0 || done.length * options.length > MAX_ALTERNATIVES) return done.map((d) => d + rest);
		done = done.flatMap((d) => options.map((option) => d + rest.slice(0, open) + option));
		rest = rest.slice(close + 1);
	}
}

// A double star followed by a slash takes two steps: before it starts, and
// inside a directory, which it must leave by a slash.
function tokenize(glob) {
	const tokens = [];
	for (let i = 0; i < glob.length; i += 1) {
		if (glob[i] === '*' && glob[i + 1] === '*') {
			while (glob[i + 1] === '*') i += 1;
			if (glob[i + 1] === '/') { tokens.push('dirs', 'inside'); i += 1; } else tokens.push('any');
		} else if (glob[i] === '*') tokens.push('star');
		else if (glob[i] === '?') tokens.push('one');
		else tokens.push({ literal: glob[i] });
	}
	return tokens;
}

/** Follows every reading of the pattern at once, one character at a time. */
function matches(tokens, path) {
	const end = tokens.length;
	let now = new Uint8Array(end + 3);
	const enter = (states, at) => {
		for (let i = at; !states[i]; ) {
			states[i] = 1;
			if (tokens[i] === 'star' || tokens[i] === 'any') i += 1;
			else if (tokens[i] === 'dirs') i += 2;
			else return;
		}
	};
	enter(now, 0);
	for (const ch of path) {
		const next = new Uint8Array(end + 3);
		for (let i = 0; i < end; i += 1) {
			if (!now[i]) continue;
			const token = tokens[i];
			if (token === 'any') enter(next, i);
			else if (token === 'star') { if (ch !== '/') enter(next, i); }
			else if (token === 'one') { if (ch !== '/') enter(next, i + 1); }
			else if (token === 'dirs') next[i + 1] = 1;
			else if (token === 'inside') { next[i] = 1; if (ch === '/') enter(next, i + 1); }
			else if (token.literal === ch) enter(next, i + 1);
		}
		now = next;
	}
	return now[end] === 1;
}

/** Matches paths with forward slashes. A pattern without one applies at any depth. */
export function globMatcher(glob) {
	const pattern = glob.replace(/\\/g, '/').replace(/^\.\//u, '').toLowerCase();
	const readings = expandGroups(pattern.includes('/') ? pattern : `**/${pattern}`).map(tokenize);
	return (path) => {
		const lower = path.toLowerCase();
		return readings.some((tokens) => matches(tokens, lower));
	};
}
