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
				if (i < s.length) i++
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
