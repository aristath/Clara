import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { parseFrontmatter } from "./frontmatter"
import { loadSkill } from "./skills"
import { OVERLAY_DIR, getCachedMergeFileLists } from "./overlay"

const AGENTS_DIR = join(process.cwd(), "..", "agents")
const OVERLAY_AGENTS_DIR = join(OVERLAY_DIR, "agents")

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
	const files = await getCachedMergeFileLists(AGENTS_DIR, OVERLAY_AGENTS_DIR, ".md")
	const results = await Promise.all(files.map((f) => loadAgentConfig(f.fullPath)))
	return results.filter((a): a is AgentConfig => a !== null)
}

export async function resolveAgent(id: string): Promise<ResolvedAgent | null> {
	// Try overlay first
	const overlayPath = join(OVERLAY_AGENTS_DIR, `${id}.md`)
	let raw: string
	try {
		raw = await readFile(overlayPath, "utf-8")
	} catch {
		// Fall back to core
		const corePath = join(AGENTS_DIR, `${id}.md`)
		try {
			raw = await readFile(corePath, "utf-8")
		} catch {
			return null
		}
	}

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
}
