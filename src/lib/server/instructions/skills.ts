import { mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { parseFrontmatter } from "./frontmatter"
import { OVERLAY_DIR, getCachedMergeFileLists, invalidateFileCache, mergeFileLists } from "../core/overlay"
import { appRoot } from "../core/app-root"

const SKILLS_DIR = join(appRoot(), "data", "skills")
const OVERLAY_SKILLS_DIR = join(OVERLAY_DIR, "skills")

export interface Skill {
	id?: string
	name: string
	description: string
	content: string
	source?: "core" | "overlay"
	disabled?: boolean
	hasCore?: boolean
	hasOverlay?: boolean
	coreSnapshot?: SkillInput
}

export interface SkillInput {
	name: string
	description: string
	content: string
	disabled?: boolean
}

function isMissingPathError(err: unknown): boolean {
	return typeof err === "object" && err !== null && "code" in err && (err as { code?: unknown }).code === "ENOENT"
}

async function readTextIfPresent(path: string): Promise<string | null> {
	try {
		return await readFile(path, "utf-8")
	} catch (err) {
		if (isMissingPathError(err)) return null
		throw err
	}
}

export async function loadSkill(skillName: string): Promise<Skill | null> {
	const overlayPath = join(OVERLAY_SKILLS_DIR, skillName, "SKILL.md")
	const corePath = join(SKILLS_DIR, skillName, "SKILL.md")
	const overlayRaw = await readTextIfPresent(overlayPath)
	if (overlayRaw !== null) {
		const { meta, body } = parseFrontmatter(overlayRaw)
		return {
			id: skillName,
			name: frontmatterString(meta.name, "name", overlayPath, skillName),
			description: frontmatterString(meta.description, "description", overlayPath, ""),
			content: body,
			source: "overlay",
			disabled: meta.disabled === true,
		}
	}
	return readSkillFromPath(corePath)
}

async function readSkillFromPath(fullPath: string, source?: "core" | "overlay"): Promise<Skill | null> {
	const raw = await readTextIfPresent(fullPath)
	if (raw === null) return null
	const parts = fullPath.split("/").filter(Boolean)
	const skillName = parts[parts.length - 2] ?? parts[parts.length - 1]
	const { meta, body } = parseFrontmatter(raw)
	return {
		id: skillName,
		name: frontmatterString(meta.name, "name", fullPath, skillName),
		description: frontmatterString(meta.description, "description", fullPath, ""),
		content: body,
		source,
		disabled: meta.disabled === true,
	}
}

export async function listSkills(): Promise<Skill[]> {
	const files = await getCachedMergeFileLists(SKILLS_DIR, OVERLAY_SKILLS_DIR, "SKILL.md")
	const skills = await Promise.all(files.map((f) => readSkillFromPath(f.fullPath, f.source)))
	return skills.filter((s): s is Skill => s !== null && s.disabled !== true)
}

export async function listSkillRecords(): Promise<Skill[]> {
	const files = await mergeFileLists(SKILLS_DIR, OVERLAY_SKILLS_DIR, "SKILL.md")
	const ids = new Set<string>()
	for (const file of files) ids.add(file.relPath.split("/")[0])
	const records: (Skill | null)[] = await Promise.all(
		[...ids].sort().map(async (id): Promise<Skill | null> => {
			const corePath = join(SKILLS_DIR, id, "SKILL.md")
			const overlayPath = join(OVERLAY_SKILLS_DIR, id, "SKILL.md")
			const [core, overlay] = await Promise.all([
				readSkillFromPath(corePath, "core"),
				readSkillFromPath(overlayPath, "overlay"),
			])
			const active = overlay ?? core
			if (!active) return null
			return {
				...active,
				id,
				source: overlay ? ("overlay" as const) : ("core" as const),
				hasCore: Boolean(core),
				hasOverlay: Boolean(overlay),
				disabled: overlay?.disabled === true,
				coreSnapshot: core
					? {
							name: core.name,
							description: core.description,
							content: core.content,
							disabled: core.disabled === true,
						}
					: undefined,
			}
		}),
	)
	return records.filter((skill): skill is Skill => skill !== null)
}

export async function saveSkill(id: string, input: SkillInput): Promise<Skill> {
	const skillId = sanitizeSkillId(id)
	const normalized = normalizeSkillInput(skillId, input)
	const path = join(OVERLAY_SKILLS_DIR, skillId, "SKILL.md")
	await mkdir(dirname(path), { recursive: true })
	await writeFile(path, formatSkill(normalized), "utf-8")
	invalidateFileCache()
	const saved = await readSkillFromPath(path, "overlay")
	if (!saved) throw new Error(`Failed to save skill ${skillId}`)
	return {
		...saved,
		id: skillId,
		source: "overlay",
		hasOverlay: true,
		hasCore: Boolean(await readSkillFromPath(join(SKILLS_DIR, skillId, "SKILL.md"), "core")),
	}
}

export async function deleteSkill(id: string): Promise<{ ok: true; mode: "removed" | "disabled" }> {
	const skillId = sanitizeSkillId(id)
	const core = await readSkillFromPath(join(SKILLS_DIR, skillId, "SKILL.md"), "core")
	if (core) {
		await saveSkill(skillId, {
			name: core.name,
			description: core.description,
			content: core.content,
			disabled: true,
		})
		return { ok: true, mode: "disabled" }
	}
	await rm(join(OVERLAY_SKILLS_DIR, skillId), { recursive: true, force: true })
	invalidateFileCache()
	return { ok: true, mode: "removed" }
}

export async function resetSkillOverlay(id: string): Promise<{ ok: true }> {
	const skillId = sanitizeSkillId(id)
	await rm(join(OVERLAY_SKILLS_DIR, skillId), { recursive: true, force: true })
	invalidateFileCache()
	return { ok: true }
}

export function sanitizeSkillId(value: string): string {
	const id = value
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9_-]+/g, "-")
		.replace(/^-+|-+$/g, "")
	if (!id) throw new Error("Skill id is required")
	return id
}

export function uniqueSkillId(base: string, existingIds: string[]): string {
	const root = sanitizeSkillId(base || "skill")
	const existing = new Set(existingIds)
	if (!existing.has(root)) return root
	for (let i = 2; ; i++) {
		const candidate = `${root}-${i}`
		if (!existing.has(candidate)) return candidate
	}
}

function normalizeSkillInput(id: string, input: SkillInput): SkillInput {
	const name = stringInput(input.name, "name").trim() || id
	const description = stringInput(input.description, "description").replace(/\s+/g, " ").trim()
	const content = stringInput(input.content, "content").replace(/\r\n/g, "\n").trim()
	if (!content && input.disabled !== true) throw new Error("Skill content is required")
	return { name, description, content, disabled: input.disabled === true }
}

function frontmatterString(value: unknown, field: string, file: string, defaultValue: string): string {
	if (value === undefined || value === null) return defaultValue
	if (typeof value !== "string") throw new Error(`${field} must be a string in ${file}`)
	return value
}

function stringInput(value: unknown, field: string): string {
	if (typeof value !== "string") throw new Error(`Skill ${field} must be a string`)
	return value
}

function formatSkill(input: SkillInput): string {
	const lines = [
		"---",
		`name: ${frontmatterValue(input.name)}`,
		`description: ${frontmatterValue(input.description)}`,
	]
	if (input.disabled === true) lines.push("disabled: true")
	lines.push("---", "", input.content.trim(), "")
	return lines.join("\n")
}

function frontmatterValue(value: string): string {
	return value.replace(/\n/g, " ").trim()
}
