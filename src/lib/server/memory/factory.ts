import { PgvectorMemoryStore } from "./pgvector"
import type { Settings } from "$lib/types/settings"
import type { MemoryStore } from "./store"

export function createMemoryStore(settings: Settings): MemoryStore {
	return new PgvectorMemoryStore(settings)
}
