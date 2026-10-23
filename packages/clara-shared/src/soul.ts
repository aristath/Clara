import type { SoulDefinition, SoulMode } from "./types.ts"

export const SOUL_MODES: readonly SoulMode[] = ["chat", "subconscious", "autonomy"]
export const SOUL_CORE = "SOUL-CORE.md"
export const SOUL_MODULE_NAME = /^SOUL-[A-Z0-9]+(?:-[A-Z0-9]+)*\.md$/

export class SoulValidationError extends Error {
	readonly status = 400
	get body() {
		return { message: this.message }
	}
}

export function coreSoul(content: string): SoulDefinition {
	return {
		modules: { [SOUL_CORE]: content },
		compositions: { chat: [SOUL_CORE], subconscious: [SOUL_CORE], autonomy: [SOUL_CORE] },
	}
}

/** Validate references before reading paths or publishing any part of a composition. */
export function validateSoulDefinition(value: unknown): SoulDefinition {
	const fail = (message: string): never => {
		throw new SoulValidationError(message)
	}
	if (!value || typeof value !== "object" || Array.isArray(value)) return fail("Provide modules and compositions")
	const { modules, compositions } = value as SoulDefinition
	if (!modules || typeof modules !== "object" || Array.isArray(modules)) return fail("SOUL modules must be an object")
	for (const [name, content] of Object.entries(modules)) {
		if (!SOUL_MODULE_NAME.test(name))
			return fail(`Invalid module name ${name}; use SOUL-NAME.md with uppercase letters, numbers and hyphens`)
		if (typeof content !== "string") return fail(`Module ${name} must contain Markdown text`)
	}
	if (!Object.hasOwn(modules, SOUL_CORE)) return fail("SOUL-CORE.md is required")
	if (!compositions || typeof compositions !== "object" || Array.isArray(compositions))
		return fail("SOUL compositions must be an object")
	if (Object.keys(compositions).some((mode) => !SOUL_MODES.includes(mode as SoulMode)))
		return fail("Unknown SOUL context; use chat, subconscious or autonomy")
	for (const mode of SOUL_MODES) {
		const names = compositions[mode]
		if (!Array.isArray(names) || names.some((name) => typeof name !== "string" || !Object.hasOwn(modules, name)))
			return fail(`${mode} must list existing module filenames in order`)
		if (new Set(names).size !== names.length) return fail(`${mode} includes a module more than once`)
		if (!names.includes(SOUL_CORE)) return fail(`${mode} must include SOUL-CORE.md`)
	}
	return {
		modules: Object.fromEntries(Object.entries(modules).sort(([a], [b]) => a.localeCompare(b))),
		compositions: Object.fromEntries(
			SOUL_MODES.map((mode) => [mode, [...compositions[mode]]]),
		) as SoulDefinition["compositions"],
	}
}

/** No trimming, headings or substitutions: module bodies are authored by Clara. */
export function composeSoul(definition: SoulDefinition, mode: SoulMode = "chat"): string {
	return definition.compositions[mode].map((name) => definition.modules[name]).join("\n\n")
}

export function isCoreOnlySoul(definition: SoulDefinition): boolean {
	return (
		Object.keys(definition.modules).length === 1 &&
		SOUL_MODES.every(
			(mode) => definition.compositions[mode].length === 1 && definition.compositions[mode][0] === SOUL_CORE,
		)
	)
}
