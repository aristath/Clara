import { readFileSync, writeFileSync } from "node:fs"
import { describe, expect, it, vi } from "vitest"
import { deviceSettingsPath } from "./settings-unit.test-support"
import { loadDeviceSettings, saveDeviceSettings, saveUserPreferences, loadSettings } from "./settings-unit.test-support"
import { userSettingsPath, runWithUserContext } from "./users"

describe("device settings durability and reconciliation", () => {
	it.each([{ llmApiKey: null, mcpServers: "invalid" }, { mcpServers: [{ command: "unused" }] }])(
		"rejects malformed settings without replacing credentials or servers: %j",
		(invalid) => {
			saveDeviceSettings({
				llmBaseUrl: "http://test.invalid/v1",
				llmApiKey: "retained-key",
				defaultModel: "previous",
				mcpServers: [{ name: "retained", command: "unused" }],
			})
			const path = deviceSettingsPath()
			const original = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>
			writeFileSync(path, JSON.stringify({ ...original, ...invalid }))
			const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined)
			try {
				expect(() => loadDeviceSettings()).toThrow("Invalid device settings field")
				expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ ...original, ...invalid })
			} finally {
				writeFileSync(path, JSON.stringify(original))
				warning.mockRestore()
			}
		},
	)

	it("shares recall and context policy across accounts while preserving workspace ownership", async () => {
		const memoryContext = {
			enabled: true,
			user: { limit: 3, minScore: 0.5 },
			assistant: { limit: 1, minScore: 0.8 },
			timeoutMs: 10000,
		}
		saveDeviceSettings({ ...loadDeviceSettings(), contextSize: 250000, memoryContext })
		for (const user of ["user-1", "clara"]) {
			await runWithUserContext(user, async () => {
				await saveUserPreferences({ workspace: `/workspace/${user}` })
				expect(await loadSettings()).toMatchObject({
					contextSize: 250000,
					memoryContext,
					workspace: `/workspace/${user}`,
				})
				const persisted = JSON.parse(readFileSync(userSettingsPath(), "utf8")) as Record<string, unknown>
				expect(persisted).not.toHaveProperty("contextSize")
				expect(persisted).not.toHaveProperty("memoryContext")
			})
		}
	})
	it("keeps concurrent asynchronous saves in their request-local profile", async () => {
		await Promise.all(
			["user-1", "clara"].map((user) =>
				runWithUserContext(user, async () => {
					await Promise.all([
						saveUserPreferences({ workspace: `/one/${user}` }),
						saveUserPreferences({ workspace: `/two/${user}` }),
					])
					expect(await loadSettings()).toMatchObject({ workspace: `/two/${user}` })
				}),
			),
		)
	})
})
