import { expect, it } from "vitest"
import { settingsEqual } from "./view"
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
