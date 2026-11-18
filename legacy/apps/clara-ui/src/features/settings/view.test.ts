import { expect, it } from "vitest"
import { coreSoul, deviceSettingsFromSettings } from "../../browser/index.js"
import { payloadFromDraft, draftFromSettings, settingsEqual } from "./view.js"
it("recognizes published JSON field-order changes while retaining ordered compositions and edits", () => {
	expect(
		settingsEqual(
			{
				modules: { "SOUL-Z.md": "Z", "SOUL-A.md": "A" },
				compositions: { chat: ["SOUL-A.md", "SOUL-Z.md"] },
				absent: undefined,
			},
			{ compositions: { chat: ["SOUL-A.md", "SOUL-Z.md"] }, modules: { "SOUL-A.md": "A", "SOUL-Z.md": "Z" } },
		),
	).toBe(true)
	expect(settingsEqual({ compositions: { chat: ["A", "Z"] } }, { compositions: { chat: ["Z", "A"] } })).toBe(false)
	expect(settingsEqual({ enabled: false }, { enabled: true })).toBe(false)
	expect(settingsEqual({ body: "a\nb" }, { body: "ab" })).toBe(false)
	expect(settingsEqual({ é: 1, é: 2 }, { é: 2, é: 1 })).toBe(true)
})

it("keeps the fractional shared history allowance through draft and device serialization", () => {
	const settings = { llmBaseUrl: "", llmApiKey: "", defaultModel: "fixture", workspace: "", mcpServers: [] }
	const draft = draftFromSettings(settings, { soul: "", user: "", soulDefinition: coreSoul("") })
	expect(draft.recentHistoryPercent).toBe(2.5)
	draft.recentHistoryPercent = 1.25
	const payload = payloadFromDraft(draft)
	expect(payload.device.recentHistoryPercent).toBe(1.25)
	expect(deviceSettingsFromSettings({ ...settings, ...payload.device }).recentHistoryPercent).toBe(1.25)
	expect(payload.preferences).not.toHaveProperty("recentHistoryPercent")
})
