import { readFile, readdir } from "node:fs/promises"
import { join } from "node:path"
import { parseFrontmatter } from "./frontmatter"
import { loadSkill } from "./skills"

const AGENTS_DIR = join(process.cwd(), "..", "agents")

export interface AgentConfig {
	id: string
	name: string
	description: string
	temperature?: number
	skills: string[]
}

export interface ResolvedAgent extends AgentConfig {
	systemPrompt: string
}

async function loadAgentConfig(filename: string): Promise<AgentConfig | null> {
	try {
		const id = filename.slice(0, -3)
		const raw = await readFile(join(AGENTS_DIR, filename), "utf-8")
		const { meta } = parseFrontmatter(raw)
		return {
			id,
			name: String(meta.name ?? id),
			description: String(meta.description ?? ""),
			temperature: typeof meta.temperature === "number" ? meta.temperature : undefined,
			skills: Array.isArray(meta.skills) ? meta.skills : [],
		}
	} catch {
		return null
	}
}

export async function listAgents(): Promise<AgentConfig[]> {
	try {
		const files = await readdir(AGENTS_DIR)
		const results = await Promise.all(files.filter((f) => f.endsWith(".md")).map(loadAgentConfig))
		return results.filter((a): a is AgentConfig => a !== null)
	} catch {
		return []
	}
}

export async function resolveAgent(id: string): Promise<ResolvedAgent | null> {
	try {
		const raw = await readFile(join(AGENTS_DIR, `${id}.md`), "utf-8")
		const { meta, body } = parseFrontmatter(raw)
		const skillNames: string[] = Array.isArray(meta.skills) ? meta.skills : []
		const loadedSkills = await Promise.all(skillNames.map(loadSkill))
		const skillBlocks = loadedSkills
			.filter((s): s is NonNullable<typeof s> => s !== null)
			.map((s) => `\n\n## Skill: ${s.name}\n\n${s.content}`)

		return {
			id,
			name: String(meta.name ?? id),
			description: String(meta.description ?? ""),
			temperature: typeof meta.temperature === "number" ? meta.temperature : undefined,
			skills: skillNames,
			systemPrompt: body + skillBlocks.join(""),
		}
	} catch {
		return null
	}
}
