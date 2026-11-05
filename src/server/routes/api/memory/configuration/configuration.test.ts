import { existsSync } from "node:fs"
import { afterEach, expect, it, vi } from "vitest"
import type { Settings, LegacyMemoryConfiguration } from "@clara/shared"
import * as settings from "$lib/server/core/settings"
import { runWithUserContext } from "$lib/server/core/users"
import { GET } from "./route"

afterEach(() => {
	vi.restoreAllMocks()
	vi.unstubAllEnvs()
})

it("resolves saved paths and built-in defaults without initializing storage or exposing credentials", async () => {
	vi.spyOn(settings, "loadSettings").mockResolvedValue({
		memoryEngine: "legacy",
		memoryStore: {
			userId: "configured-scope",
			collectionName: "configured-collection",
			embeddingApiKey: "secret-saved-key",
		},
	} as Settings)
	const one = await runWithUserContext(
		"config-one",
		async () => (await (await GET()).json()) as LegacyMemoryConfiguration,
	)
	const two = await runWithUserContext(
		"config-two",
		async () => (await (await GET()).json()) as LegacyMemoryConfiguration,
	)
	expect(one.collections.normal).toContain("/users/configured-scope/memories/configured-collection")
	expect(one.collections.normal).toBe(two.collections.normal)
	expect(existsSync(one.collections.normal)).toBe(false)
	expect(one.defaults).toEqual({
		scope: "clara",
		collection: "clara_memories",
		embedding: {
			model: "BAAI/bge-m3",
			baseUrl: "http://127.0.0.1:18200/v1",
			dimensions: 1024,
		},
	})
	expect(one.revisionPrompt).toContain("complete plan")
	expect(one.reviewPrompt).toContain("supplied current memories")
	expect(one.organizationPrompt).toContain("candidate matches")
	expect(JSON.stringify(one)).not.toContain("secret-")
})

it("resolves an unset scope through the same defaults as the engine", async () => {
	vi.spyOn(settings, "loadSettings").mockResolvedValue({
		memoryEngine: "legacy",
	} as Settings)
	const result = (await (await GET()).json()) as LegacyMemoryConfiguration
	expect(result.defaults.scope).toBe("clara")
	expect(result.collections.normal).toContain("/users/clara/memories/clara_memories")
})
