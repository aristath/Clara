import { readFile, readdir } from "node:fs/promises"
import { join } from "node:path"
import { parseFrontmatter } from "./frontmatter"

const SKILLS_DIR = join(process.cwd(), "..", "skills")

export interface Skill {
	name: string
	description: string
	content: string
}

export async function loadSkill(skillName: string): Promise<Skill | null> {
	try {
		const raw = await readFile(join(SKILLS_DIR, skillName, "SKILL.md"), "utf-8")
		const { meta, body } = parseFrontmatter(raw)
		return {
			name: String(meta.name ?? skillName),
			description: String(meta.description ?? ""),
			content: body,
		}
	} catch {
		return null
	}
}

export async function listSkills(): Promise<Skill[]> {
	try {
		const entries = await readdir(SKILLS_DIR, { withFileTypes: true })
		const dirs = entries.filter((e) => e.isDirectory()).map((e) => e.name)
		const skills = await Promise.all(dirs.map(loadSkill))
		return skills.filter((s): s is Skill => s !== null)
	} catch {
		return []
	}
}
