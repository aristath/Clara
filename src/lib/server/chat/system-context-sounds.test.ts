import { beforeAll, expect, it, vi } from "vitest"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { Settings } from "@clara/shared"
import { runWithUserContext, userDataDir } from "../core/users"
import { loadSoundCatalog, saveSoundCatalog } from "../integrations/sound-library"
import { ShortcodeStore } from "../shortcodes/store"
import { createRunToolExposure } from "./tool-exposure"
import { prepareSystemContext } from "./system-context"

vi.mock("../presence/context", () => ({ roomContext: () => Promise.resolve("") }))
vi.mock("../memory/vocabulary-context", () => ({ memoryVocabularyContext: () => Promise.resolve("") }))
const settings: Settings = {
	llmBaseUrl: "http://unused.invalid",
	llmApiKey: "test",
	defaultModel: "test",
	workspace: "/tmp",
	mcpServers: [],
}
beforeAll(async () => {
	await new ShortcodeStore().save("sfx", JSON.parse(readFileSync("data/shortcodes/sfx.json", "utf8")))
})
function exposure(denied = false, blacklisted = false) {
	return createRunToolExposure({
		mcpLease: {
			handles: () => [],
			states: () => [],
			ensureConnected: () => Promise.resolve(null),
			release: () => Promise.resolve(),
		},
		mcpServers: [],
		permissionScope: {
			profile: "chat",
			settings: {
				toolPermissions: {
					profiles: {
						chat: {
							default: "allow",
							tools: denied ? { play_sfx: "deny" } : {},
							shortcodes: blacklisted ? { sfx: "deny" } : {},
						},
					},
				},
			},
		},
	})
}
async function catalog(description = "A brief amused laugh") {
	const draft = await loadSoundCatalog()
	draft.presets.push(
		{ name: "private-component", description: "Hidden", sequence: draft.recordings[0].name, enabled: false },
		{ name: "visible-preset", description, sequence: "private-component pause-100ms", enabled: true, loop: false },
	)
	return saveSoundCatalog(draft)
}
it("injects enabled metadata beside SFX guidance and refreshes it without changing older frames", async () => {
	await runWithUserContext("sound-context-refresh", async () => {
		const saved = await catalog("Brief amusement, literal {{USER}}")
		const input = { settings, workspace: "/tmp", exposure: exposure() }
		const first = await prepareSystemContext(input)
		const text = first.render()
		expect(text).toContain("### Available vocal sound presets")
		expect(text).toContain(
			JSON.stringify([{ name: "visible-preset", description: "Brief amusement, literal {{USER}}", loop: false }]),
		)
		expect(text).toContain("no catalogue lookup is needed")
		expect(text).not.toContain("private-component")
		expect(text).not.toContain(saved.recordings[0].file)
		saved.presets[1].description = "Updated description"
		saved.presets[1].loop = true
		const updated = await saveSoundCatalog(saved)
		expect((await prepareSystemContext(input)).render()).toContain(
			JSON.stringify([{ name: "visible-preset", description: "Updated description", loop: true }]),
		)
		expect(first.render()).toBe(text)
		updated.presets[1].enabled = false
		await saveSoundCatalog(updated)
		expect((await prepareSystemContext(input)).render()).not.toContain("Available vocal sound presets")
	})
})
it("keeps catalogue data user-scoped and out of denied, disabled and tool-only contexts", async () => {
	await runWithUserContext("sound-context-allowed", async () => {
		await catalog()
		const input = { settings, workspace: "/tmp", exposure: exposure() }
		for (const overrides of [
			{ toolsEnabled: false },
			{ kind: "tool" as const },
			{ exposure: exposure(true) },
			{ exposure: exposure(false, true) },
		])
			expect((await prepareSystemContext({ ...input, ...overrides })).render()).not.toContain("visible-preset")
		await runWithUserContext("sound-context-other", async () => {
			expect((await prepareSystemContext(input)).render()).not.toContain("visible-preset")
		})
		const store = new ShortcodeStore()
		const saved = store.readRecipe("sfx")
		await store.save("sfx", { ...saved.recipe, enabled: false })
		try {
			expect((await prepareSystemContext(input)).render()).not.toContain("visible-preset")
		} finally {
			await store.save("sfx", saved.recipe)
		}
	})
})
it("omits an unreadable catalogue without blocking a conversation", async () => {
	await runWithUserContext("sound-context-invalid", async () => {
		await catalog()
		writeFileSync(join(userDataDir(), "sound-library.json"), "invalid JSON")
		const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined)
		try {
			const frame = await prepareSystemContext({ settings, workspace: "/tmp", exposure: exposure() })
			expect(frame.render()).not.toContain("Available vocal sound presets")
			expect(warn).toHaveBeenCalledWith("sound catalog context lookup skipped:", expect.any(String))
		} finally {
			warn.mockRestore()
		}
	})
})
