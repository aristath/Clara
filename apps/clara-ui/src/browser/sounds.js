export function validateSoundName(name) {
	if (!/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(name) || name.startsWith("pause-"))
		throw new Error("Sound names must use lowercase letters, numbers and hyphens, and cannot start with pause-.")
	return name
}
export function parseSoundSequence(sequence) {
	if (typeof sequence !== "string" || !sequence.trim()) throw new Error("Enter at least one sound.")
	const steps = sequence
		.trim()
		.split(/\s+/)
		.map((token) => {
			const choice = /^oneOf\(([^()]*)\)$/.exec(token)
			if (choice) {
				const names = choice[1].split(",").map(validateSoundName)
				if (new Set(names).size < 2 || new Set(names).size !== names.length)
					throw new Error("oneOf needs at least two different sound or preset names.")
				return { type: "oneOf", names }
			}
			const pause = /^pause-(\d+(?:\.\d+)?)(ms|s)$/.exec(token)
			if (pause) {
				const milliseconds = Number(pause[1]) * (pause[2] === "s" ? 1000 : 1)
				if (!Number.isSafeInteger(milliseconds) || milliseconds < 0)
					throw new Error(`Invalid pause: ${token}. Use whole milliseconds or seconds, such as pause-500ms.`)
				return { type: "pause", milliseconds }
			}
			if (token.startsWith("pause-")) throw new Error(`Invalid pause: ${token}. Use pause-1s or pause-500ms.`)
			return { type: "sound", name: validateSoundName(token) }
		})
	if (!steps.some((step) => step.type !== "pause")) throw new Error("A sequence must contain a sound.")
	return steps
}
