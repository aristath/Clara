export const SOUL_MODES = ["chat", "subconscious", "autonomy"]
export const SOUL_CORE = "SOUL-CORE.md"
export const SOUL_SUBCONSCIOUS_CORE = "SOUL-CORE-SUBCONSCIOUS.md"
export const isSubconsciousModule = (name) => /^SOUL-[A-Z0-9]+(?:-[A-Z0-9]+)*-SUBCONSCIOUS\.md$/.test(name)
export const SOUL_MODULE_NAME = /^SOUL-[A-Z0-9]+(?:-[A-Z0-9]+)*\.md$/
export function coreSoul(content) {
	return {
		modules: { [SOUL_CORE]: content, [SOUL_SUBCONSCIOUS_CORE]: content },
		compositions: { chat: [SOUL_CORE], subconscious: [SOUL_SUBCONSCIOUS_CORE], autonomy: [SOUL_SUBCONSCIOUS_CORE] },
	}
}
/** No trimming, headings or substitutions: module bodies are authored by Clara. */
export function composeSoul(definition, mode = "chat") {
	return definition.compositions[mode].map((name) => definition.modules[name]).join("\n\n")
}

// Preserve the native validation error's public status for current tooling callers.
export class SoulValidationError extends Error {
	status = 400
	get body() {
		return { message: this.message }
	}
}
