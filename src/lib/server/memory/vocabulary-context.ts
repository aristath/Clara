import type { Settings } from "$lib/types/settings"
import { loadSettings } from "../core/settings"
import { llmString } from "../llm/strings"
import { markdownMemoryEnabled, markdownMemoryEngine } from "./markdown-config"

/** Refreshed at every model request, including requests following a memory write. */
export async function memoryVocabularyContext(settings?: Settings, signal?: AbortSignal): Promise<string | null> {
	try {
		const effective = settings ?? (await loadSettings())
		if (!markdownMemoryEnabled(effective)) return llmString("memory.backend.unconfigured")
		const vocabularies = await Promise.all(
			(["normal", "legacy"] as const).map(async (collection) => {
				const result = await markdownMemoryEngine(effective, collection).run("taxonomies", undefined, {
					signal,
				})
				return [
					collection,
					{ names: result.names, ...(result.diagnostics?.length ? { incomplete: true } : {}) },
				] as const
			}),
		)
		return llmString("memory.taxonomies.context", {
			vocabularies: JSON.stringify(Object.fromEntries(vocabularies)),
		})
	} catch (error) {
		if (signal?.aborted) throw error
		console.warn("Memory taxonomy discovery unavailable", error instanceof Error ? error.message : String(error))
		return llmString("memory.taxonomies.unavailable")
	}
}
