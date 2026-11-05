import { firstNonEmpty, type SkillRecord, type SkillInput } from "@clara/shared"
export const newSkillInput: SkillInput = {
	name: "new-skill",
	description: "Describe when this skill should be used.",
	content: "# New Skill\n\nDescribe the repeatable procedure this skill teaches.",
	disabled: false,
}
export function skillDraft(skill: SkillRecord | null): SkillInput {
	return {
		name: skill?.name ?? "",
		description: skill?.description ?? "",
		content: skill?.content ?? "",
		disabled: !!skill?.disabled,
	}
}
/** The same empty/string normalization accepted by the existing skills API. */
export function skillInput(draft: SkillInput, id: string): SkillInput {
	return {
		name: firstNonEmpty(draft.name) ?? id,
		description: firstNonEmpty(draft.description) ?? "",
		content: firstNonEmpty(draft.content) ?? "",
		disabled: !!draft.disabled,
	}
}
export function groupSkills(skills: SkillRecord[]): [string, SkillRecord[]][] {
	const disabled = skills.filter((skill) => skill.disabled)
	const overlays = skills.filter((skill) => !skill.disabled && skill.source === "overlay")
	const core = skills.filter((skill) => !skill.disabled && skill.source === "core")
	return [
		["Overlay", overlays] as [string, SkillRecord[]],
		["Core", core] as [string, SkillRecord[]],
		["Disabled", disabled] as [string, SkillRecord[]],
	].filter(([, items]) => items.length > 0)
}

export function skillMatchesInput(record: SkillRecord, input: SkillInput) {
	const canonical = (draft: SkillInput) => {
		const value = skillInput(draft, record.id)
		return {
			...value,
			name: value.name.replace(/\n/g, " "),
			description: value.description.replace(/\s+/g, " "),
			content: value.content.replace(/\r\n/g, "\n"),
		}
	}
	return JSON.stringify(canonical(skillDraft(record))) === JSON.stringify(canonical(input))
}
