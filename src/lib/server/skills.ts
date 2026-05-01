import { readFile } from "node:fs/promises"
import { createHash } from "node:crypto"
import { join } from "node:path"
import { parseFrontmatter } from "./frontmatter"
import { OVERLAY_DIR, getCachedMergeFileLists } from "./overlay"

const SKILLS_DIR = join(process.cwd(), "data", "skills")
const OVERLAY_SKILLS_DIR = join(OVERLAY_DIR, "skills")

export interface Skill {
	name: string
	description: string
	content: string
	version: string
}

export async function loadSkill(skillName: string): Promise<Skill | null> {
	// Try overlay first (override wins), then core
	const overlayPath = join(OVERLAY_SKILLS_DIR, skillName, "SKILL.md")
	const corePath = join(SKILLS_DIR, skillName, "SKILL.md")
	try {
		const raw = await readFile(overlayPath, "utf-8")
		const { meta, body } = parseFrontmatter(raw)
		return {
			name: String(meta.name ?? skillName),
			description: String(meta.description ?? ""),
			content: body,
			version: hashSkill(body),
		}
	} catch {
		return readSkillFromPath(corePath)
	}
}

async function readSkillFromPath(fullPath: string): Promise<Skill | null> {
	try {
		const raw = await readFile(fullPath, "utf-8")
		const parts = fullPath.split("/").filter(Boolean)
		const skillName = parts[parts.length - 2] ?? parts[parts.length - 1]
		const { meta, body } = parseFrontmatter(raw)
		return {
			name: String(meta.name ?? skillName),
			description: String(meta.description ?? ""),
			content: body,
			version: hashSkill(body),
		}
	} catch {
		return null
	}
}

export async function listSkills(): Promise<Skill[]> {
	const files = await getCachedMergeFileLists(SKILLS_DIR, OVERLAY_SKILLS_DIR, "SKILL.md")
	const skills = await Promise.all(files.map((f) => readSkillFromPath(f.fullPath)))
	return skills.filter((s): s is Skill => s !== null)
}

function hashSkill(content: string): string {
	return createHash("sha256").update(content).digest("hex").slice(0, 12)
}
