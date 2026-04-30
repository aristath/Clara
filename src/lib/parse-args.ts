/**
 * Tokenize a shell-style args string. Supports double-quoted strings,
 * single-quoted strings, and backslash-escaped characters inside double
 * quotes. Empty input returns an empty array.
 *
 * Examples:
 *   parseArgs('--root /tmp')              -> ['--root', '/tmp']
 *   parseArgs('--root "/path with spaces"') -> ['--root', '/path with spaces']
 *   parseArgs("--name 'foo bar'")         -> ['--name', 'foo bar']
 *   parseArgs('a "b\\"c"')                -> ['a', 'b"c']
 */
export function parseArgs(input: string): string[] {
	const out: string[] = []
	let i = 0
	const s = input

	while (i < s.length) {
		while (i < s.length && /\s/.test(s[i])) i++
		if (i >= s.length) break
		let token = ""
		while (i < s.length && !/\s/.test(s[i])) {
			const c = s[i]
			if (c === '"') {
				i++
				while (i < s.length && s[i] !== '"') {
					if (s[i] === "\\" && i + 1 < s.length) {
						token += s[i + 1]
						i += 2
					} else {
						token += s[i]
						i++
					}
				}
				if (i < s.length) i++ // consume closing quote
			} else if (c === "'") {
				i++
				while (i < s.length && s[i] !== "'") {
					token += s[i]
					i++
				}
				if (i < s.length) i++
			} else {
				token += c
				i++
			}
		}
		out.push(token)
	}

	return out
}
