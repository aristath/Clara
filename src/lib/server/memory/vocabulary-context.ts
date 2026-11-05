import { isLegacyMemory } from "./active"
import type { Settings } from "$lib/types/settings"
import { loadSettings } from "../core/settings"
import { markdownMemoryEngine } from "./markdown-config"

/** Refreshed at every model request, including requests following a memory write. */
export async function memoryVocabularyContext(settings?: Settings, signal?: AbortSignal): Promise<string | null> {
	try {
		const effective = settings ?? (await loadSettings())
		if (!isLegacyMemory(effective)) return null
		const result = await markdownMemoryEngine(effective).run("taxonomies", undefined, { signal })
		return JSON.stringify({
			names: result.names,
			...(result.diagnostics?.length ? { incomplete: true } : {}),
		})
	} catch (error) {
		if (signal?.aborted) throw error
		console.warn("Memory taxonomy discovery unavailable", error instanceof Error ? error.message : String(error))
		return JSON.stringify({ unavailable: true, incomplete: true })
	}
}
