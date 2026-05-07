import { Mem0MemoryStore } from "./mem0"
import type { Settings } from "$lib/types/settings"
import type { MemoryStore } from "./store"

export function createMemoryStore(settings: Settings): MemoryStore {
	return new Mem0MemoryStore(settings)
}
