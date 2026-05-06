import { OpenMemoryStore } from "./openmemory"
import type { Settings } from "./settings"
import type { MemoryStore } from "./memory-store"

export function createMemoryStore(settings: Settings): MemoryStore {
	return new OpenMemoryStore(settings)
}
