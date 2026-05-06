import { Mem0MemoryStore } from "./mem0"
import { OpenMemoryStore } from "./openmemory"
import type { Settings } from "./settings"
import type { MemoryStore } from "./memory-store"

export function createMemoryStore(settings: Settings): MemoryStore {
	if (settings.memoryStore?.backend === "mem0") return new Mem0MemoryStore(settings)
	return new OpenMemoryStore(settings)
}
