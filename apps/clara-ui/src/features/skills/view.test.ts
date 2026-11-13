import { expect, it } from "vitest"
import type { SkillRecord } from "../../browser/index.js"
import { groupSkills, newSkillInput, skillDraft, skillInput, skillMatchesInput } from "./view.js"
const record: SkillRecord = {
	id: "example",
	name: "Example",
	description: "Description",
	content: "\n# Body\n",
	disabled: false,
	source: "core",
	hasCore: true,
	hasOverlay: false,
}
it("recognizes canonical skill serialization without accepting different content or disabled state", () => {
	const input = { name: " Example ", description: " Description ", content: "# Body", disabled: false }
	expect(skillMatchesInput(record, input)).toBe(true)
	expect(
		skillMatchesInput(
			{ ...record, description: "Two lines", content: "\n# Body\n\nMore\n" },
			{ ...input, description: " Two\r\n  lines ", content: "# Body\r\n\r\nMore" },
		),
	).toBe(true)
	expect(skillMatchesInput({ ...record, content: "# Changed" }, input)).toBe(false)
	expect(skillMatchesInput({ ...record, disabled: true }, input)).toBe(false)
	expect(skillInput({ ...input, name: "  ", description: " \n", content: "  " }, "example")).toEqual({
		name: "example",
		description: "",
		content: "",
		disabled: false,
	})
	expect(skillDraft(null)).toEqual({ name: "", description: "", content: "", disabled: false })
	expect(skillDraft(record)).toEqual({
		name: record.name,
		description: record.description,
		content: record.content,
		disabled: false,
	})
	expect(newSkillInput.content).toContain("# New Skill")
})
it("keeps predecessor group ordering, disabled precedence and original record order", () => {
	const overlay = { ...record, id: "custom", source: "overlay" as const, hasCore: false, hasOverlay: true }
	const disabled = { ...record, id: "disabled", disabled: true }
	expect(groupSkills([record, disabled, overlay])).toEqual([
		["Overlay", [overlay]],
		["Core", [record]],
		["Disabled", [disabled]],
	])
	expect(groupSkills([disabled])).toEqual([["Disabled", [disabled]]])
	expect(groupSkills([])).toEqual([])
})
