import { existsSync } from "node:fs"
import { afterEach, expect, it, vi } from "vitest"
import type { Settings, MemoryConfiguration } from "@clara/shared"
import * as settings from "$lib/server/core/settings"
import { runWithUserContext } from "$lib/server/core/users"
import { GET } from "./route"

afterEach(() => {
	vi.restoreAllMocks()
	vi.unstubAllEnvs()
})

it.each([undefined, "mem0", "markdown"] as const)(
	"resolves saved paths and inherited defaults without initializing backend %s or exposing credentials",
	async (backend) => {
		vi.stubEnv("MEM0_USER_ID", "inherited-scope")
		vi.stubEnv("MEM0_COLLECTION", "inherited-collection")
		vi.stubEnv("MEM0_EMBEDDING_MODEL", "inherited-model")
		vi.stubEnv("MEM0_EMBEDDING_BASE_URL", "http://inherited/v1")
		vi.stubEnv("MEM0_EMBEDDING_API_KEY", "secret-environment-key")
		vi.stubEnv("MEM0_EMBEDDING_DIMS", "1024")
		vi.spyOn(settings, "loadSettings").mockResolvedValue({
			memoryStore: {
				backend,
				mem0: {
					userId: "configured-scope",
					collectionName: "configured-collection",
					embeddingApiKey: "secret-saved-key",
				},
			},
		} as Settings)
		const one = await runWithUserContext(
			"config-one",
			async () => (await (await GET()).json()) as MemoryConfiguration,
		)
		const two = await runWithUserContext(
			"config-two",
			async () => (await (await GET()).json()) as MemoryConfiguration,
		)
		expect(one.collections.normal).toContain("/users/configured-scope/memories/configured-collection")
		expect(one.collections.normal).toBe(two.collections.normal)
		expect(one.collections.legacy).toContain("/users/config-one/legacy/memory-engine")
		expect(two.collections.legacy).toContain("/users/config-two/legacy/memory-engine")
		expect(existsSync(one.collections.normal)).toBe(false)
		expect(existsSync(one.collections.legacy)).toBe(false)
		expect(one.defaults).toEqual({
			scope: "inherited-scope",
			collection: "inherited-collection",
			embedding: { model: "inherited-model", baseUrl: "http://inherited/v1", dimensions: 1024 },
		})
		expect(JSON.stringify(one)).not.toContain("secret-")
	},
)

it("resolves an unset scope through the same defaults as the engine", async () => {
	vi.stubEnv("MEM0_USER_ID", "")
	vi.stubEnv("MEM0_COLLECTION", "")
	vi.spyOn(settings, "loadSettings").mockResolvedValue({} as Settings)
	const result = (await (await GET()).json()) as MemoryConfiguration
	expect(result.defaults.scope).toBe("clara")
	expect(result.collections.normal).toContain("/users/clara/memories/clara_memories")
})
