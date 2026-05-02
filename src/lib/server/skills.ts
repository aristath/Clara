import { mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { createHash } from "node:crypto"
import { dirname, join } from "node:path"
import { parseFrontmatter } from "./frontmatter"
import { OVERLAY_DIR, getCachedMergeFileLists, invalidateFileCache, mergeFileLists } from "./overlay"

const SKILLS_DIR = join(process.cwd(), "data", "skills")
const OVERLAY_SKILLS_DIR = join(OVERLAY_DIR, "skills")

export interface Skill {
	id?: string
	name: string
	description: string
	content: string
	version: string
	source?: "core" | "overlay"
	disabled?: boolean
	hasCore?: boolean
	hasOverlay?: boolean
}

export interface SkillInput {
	name: string
	description: string
	content: string
	disabled?: boolean
}

export async function loadSkill(skillName: string): Promise<Skill | null> {
	// Try overlay first (override wins), then core
	const overlayPath = join(OVERLAY_SKILLS_DIR, skillName, "SKILL.md")
	const corePath = join(SKILLS_DIR, skillName, "SKILL.md")
	try {
		const raw = await readFile(overlayPath, "utf-8")
		const { meta, body } = parseFrontmatter(raw)
		return {
			id: skillName,
			name: String(meta.name ?? skillName),
			description: String(meta.description ?? ""),
			content: body,
			version: hashSkill(body),
			source: "overlay",
			disabled: meta.disabled === true,
		}
	} catch {
		return readSkillFromPath(corePath)
	}
}

async function readSkillFromPath(fullPath: string, source?: "core" | "overlay"): Promise<Skill | null> {
	try {
		const raw = await readFile(fullPath, "utf-8")
		const parts = fullPath.split("/").filter(Boolean)
		const skillName = parts[parts.length - 2] ?? parts[parts.length - 1]
		const { meta, body } = parseFrontmatter(raw)
		return {
			id: skillName,
			name: String(meta.name ?? skillName),
			description: String(meta.description ?? ""),
			content: body,
			version: hashSkill(body),
			source,
			disabled: meta.disabled === true,
		}
	} catch {
		return null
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
	const records: Array<Skill | null> = await Promise.all([...ids].sort().map(async (id): Promise<Skill | null> => {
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
			source: overlay ? "overlay" as const : "core" as const,
			hasCore: Boolean(core),
			hasOverlay: Boolean(overlay),
			disabled: overlay?.disabled === true,
		}
	}))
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
	return { ...saved, id: skillId, source: "overlay", hasOverlay: true, hasCore: Boolean(await readSkillFromPath(join(SKILLS_DIR, skillId, "SKILL.md"), "core")) }
}

export async function deleteSkill(id: string): Promise<{ ok: true; mode: "removed" | "disabled" }> {
	const skillId = sanitizeSkillId(id)
	const core = await readSkillFromPath(join(SKILLS_DIR, skillId, "SKILL.md"), "core")
	const overlayPath = join(OVERLAY_SKILLS_DIR, skillId, "SKILL.md")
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
	const id = value.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "")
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

function hashSkill(content: string): string {
	return createHash("sha256").update(content).digest("hex").slice(0, 12)
}

function normalizeSkillInput(id: string, input: SkillInput): SkillInput {
	const name = String(input.name || id).trim() || id
	const description = String(input.description || "").replace(/\s+/g, " ").trim()
	const content = String(input.content || "").replace(/\r\n/g, "\n").trim()
	if (!content && input.disabled !== true) throw new Error("Skill content is required")
	return { name, description, content, disabled: input.disabled === true }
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
