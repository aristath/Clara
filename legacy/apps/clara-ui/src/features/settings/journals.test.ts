import { expect, it } from "vitest"
import { coreSoul } from "../../browser/index.js"
import { draftFromSettings } from "./view.js"
import { newEditor } from "../automations/view.js"
import {
	settingsDraftFromJournal,
	templateDraftFromJournal,
	soundDraftFromJournal,
	automationJournal,
} from "./journals.js"
const defaults = draftFromSettings(
	{ llmBaseUrl: "", llmApiKey: "fresh-key", defaultModel: "fixture", workspace: "", mcpServers: [] },
	{ soul: "", user: "", soulDefinition: coreSoul("") },
)
it("restores equivalent numeric switches and unfinished text without restoring credentials", () => {
	const restored = settingsDraftFromJournal(
		{
			...defaults,
			contextSize: "8192",
			recentHistoryPercent: "1.25",
			audioAutoPlay: "false",
			llmApiKey: "old-key",
			user: "unfinished **text",
		},
		defaults,
	)
	expect(restored.contextSize).toBe(8192)
	expect(restored.recentHistoryPercent).toBe(1.25)
	expect(restored.audioAutoPlay).toBe(false)
	expect(restored.llmApiKey).toBe("fresh-key")
	expect(restored.user).toBe("unfinished **text")
	expect(() => settingsDraftFromJournal({ ...defaults, mcpServers: [null] }, defaults)).toThrow()
	expect(() =>
		settingsDraftFromJournal({ ...defaults, soulDefinition: { modules: {}, compositions: { chat: 3 } } }, defaults),
	).toThrow()
	expect(() => settingsDraftFromJournal({ ...defaults, audioInputDevices: [{}] }, defaults)).toThrow()
})
it("keeps editable incomplete sound/template work but rejects unusable nested records", () => {
	const catalog = {
		revision: "1",
		recordings: [],
		presets: [{ name: "new", description: "unfinished", sequence: "oneOf(", enabled: false }],
	}
	expect(soundDraftFromJournal(catalog).presets[0].sequence).toBe("oneOf(")
	expect(() => soundDraftFromJournal({ ...catalog, presets: [null] })).toThrow()
	expect(() =>
		templateDraftFromJournal(
			{ template: "", enabled: false, request: "{}", document: { model: "fixture", revision: "1" } },
			"fixture",
		),
	).toThrow()
})
it("retains full recurrence in rule drafts and isolates broken snapshots and decision journals", () => {
	const editor = newEditor("Europe/Athens")
	editor.name = ""
	editor.cooldownMinutes = 3
	if (editor.trigger.kind === "time")
		editor.trigger.recurrence = {
			frequency: "monthly",
			byDay: [{ day: "mo", nthOfPeriod: "2" }],
			byMonth: ["3"],
			count: "4",
		}
	const restored = automationJournal({
		editor,
		snapshot: JSON.stringify(editor),
		pendingDecisions: { run: { status: "prepared", action: "approve" } },
	})
	expect(restored.editor?.trigger).toMatchObject({ recurrence: { byDay: [{ day: "mo", nthOfPeriod: 2 }], count: 4 } })
	expect(restored.pendingDecisions.run.action).toBe("approve")
	expect(() => automationJournal({ editor, snapshot: "{" })).toThrow()
	expect(() => automationJournal({ pendingDecisions: { run: null } })).toThrow()
	expect(() => automationJournal({ editor: { ...editor, trigger: { kind: "time", at: null } } })).toThrow()
})
