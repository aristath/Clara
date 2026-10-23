import type { SoulDefinition, SoulMode } from "./types.ts"

export const SOUL_MODES: readonly SoulMode[] = ["chat", "subconscious", "autonomy"]
export const SOUL_CORE = "SOUL-CORE.md"
export const SOUL_SUBCONSCIOUS_CORE = "SOUL-CORE-SUBCONSCIOUS.md"
export type SoulVoice = "front" | "subconscious"
export interface SoulView {
	modules: Record<string, string>
	compositions: Partial<Record<SoulMode, string[]>>
}

export const isSubconsciousModule = (name: string) => /^SOUL-[A-Z0-9]+(?:-[A-Z0-9]+)*-SUBCONSCIOUS\.md$/.test(name)
export const subconsciousModule = (name: string) => name.replace(/\.md$/, "-SUBCONSCIOUS.md")
export const logicalSoulModule = (name: string) => name.replace(/-SUBCONSCIOUS\.md$/, ".md")
export const soulVoiceModes = (voice: SoulVoice): readonly SoulMode[] =>
	voice === "front" ? ["chat"] : ["subconscious", "autonomy"]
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
		const core = mode !== "chat" && names.includes(SOUL_SUBCONSCIOUS_CORE) ? SOUL_SUBCONSCIOUS_CORE : SOUL_CORE
		if (!names.includes(core)) return fail(`${mode} must include ${core}`)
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

/** Upgrade shared definitions without rewriting text or changing any assembled context. */
export function isolateSoulDefinition(value: SoulDefinition): SoulDefinition {
	const definition = validateSoulDefinition(value)
	const privateModes = soulVoiceModes("subconscious")
	const legacy =
		!Object.hasOwn(definition.modules, SOUL_SUBCONSCIOUS_CORE) ||
		privateModes.some((mode) => definition.compositions[mode].some((name) => !isSubconsciousModule(name)))
	if (legacy) {
		for (const [name, content] of Object.entries(definition.modules)) {
			if (isSubconsciousModule(name)) continue
			const target = subconsciousModule(name)
			if (Object.hasOwn(definition.modules, target)) {
				if (
					definition.modules[target] !== content &&
					privateModes.some((mode) => definition.compositions[mode].includes(name))
				)
					throw new SoulValidationError(`Cannot migrate ${name}: ${target} already contains different words`)
			} else definition.modules[target] = content
		}
		for (const mode of privateModes)
			definition.compositions[mode] = definition.compositions[mode].map((name) =>
				isSubconsciousModule(name) ? name : subconsciousModule(name),
			)
	}
	for (const mode of SOUL_MODES) {
		const inner = mode !== "chat"
		const core = inner ? SOUL_SUBCONSCIOUS_CORE : SOUL_CORE
		if (!definition.compositions[mode].includes(core)) throw new SoulValidationError(`${mode} must include ${core}`)
		if (definition.compositions[mode].some((name) => isSubconsciousModule(name) !== inner))
			throw new SoulValidationError(`${mode} can only include its own voice's SOUL modules`)
	}
	return validateSoulDefinition(definition)
}

/** Logical authoring view: neither voice receives the other's files or ordering lists. */
export function soulView(value: SoulDefinition, voice: SoulVoice): SoulView {
	const definition = isolateSoulDefinition(value)
	const inner = voice === "subconscious"
	return {
		modules: Object.fromEntries(
			Object.entries(definition.modules)
				.filter(([name]) => isSubconsciousModule(name) === inner)
				.map(([name, content]) => [inner ? logicalSoulModule(name) : name, content]),
		),
		compositions: Object.fromEntries(
			soulVoiceModes(voice).map((mode) => [
				mode,
				definition.compositions[mode].map((name) => (inner ? logicalSoulModule(name) : name)),
			]),
		),
	}
}

export function isCoreOnlySoul(definition: SoulDefinition): boolean {
	return (
		SOUL_MODES.every((mode) => {
			const names = definition.compositions[mode]
			return (
				names.length === 1 &&
				(names[0] === SOUL_CORE || (mode !== "chat" && names[0] === SOUL_SUBCONSCIOUS_CORE))
			)
		}) && Object.keys(definition.modules).every((name) => name === SOUL_CORE || name === SOUL_SUBCONSCIOUS_CORE)
	)
}
