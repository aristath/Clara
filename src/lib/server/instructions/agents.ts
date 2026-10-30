import { readFile } from "node:fs/promises"
import { join, basename } from "node:path"
import { parseFrontmatter } from "./frontmatter"
import { loadSkill } from "./skills"
import { OVERLAY_DIR, getCachedMergeFileLists } from "../core/overlay"
import { appRoot } from "../core/app-root"
import { llmString } from "../llm/strings"
import type { AgentConfig, ResolvedAgent } from "$lib/types/agents"

const AGENTS_DIR = join(appRoot(), "data", "agents")
const OVERLAY_AGENTS_DIR = join(OVERLAY_DIR, "agents")

async function loadAgentConfig(fullPath: string): Promise<AgentConfig | null> {
	const raw = await readTextIfPresent(fullPath)
	if (raw === null) return null
	const id = basename(fullPath, ".md")
	const { meta } = parseFrontmatter(raw)
	return {
		id,
		name: frontmatterString(meta.name, "name", fullPath, id),
		description: frontmatterString(meta.description, "description", fullPath, ""),
		temperature: typeof meta.temperature === "number" ? meta.temperature : undefined,
		skills: Array.isArray(meta.skills) ? meta.skills : [],
	}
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

export async function listAgents(): Promise<AgentConfig[]> {
	const files = await getCachedMergeFileLists(AGENTS_DIR, OVERLAY_AGENTS_DIR, ".md")
	const results = await Promise.all(files.map((f) => loadAgentConfig(f.fullPath)))
	return results.filter((a): a is AgentConfig => a !== null)
}

export async function resolveAgent(id: string, options: { skills?: boolean } = {}): Promise<ResolvedAgent | null> {
	const overlayPath = join(OVERLAY_AGENTS_DIR, `${id}.md`)
	const corePath = join(AGENTS_DIR, `${id}.md`)
	let sourcePath = overlayPath
	let raw = await readTextIfPresent(overlayPath)
	if (raw === null) {
		sourcePath = corePath
		raw = await readTextIfPresent(corePath)
	}
	if (raw === null) return null

	const { meta, body } = parseFrontmatter(raw)
	const skillNames: string[] = options.skills !== false && Array.isArray(meta.skills) ? meta.skills : []
	const loadedSkills = await Promise.all(skillNames.map(loadSkill))
	const skillBlocks = loadedSkills
		.filter((s): s is NonNullable<typeof s> => s !== null && s.disabled !== true)
		.map((s) => llmString("agents.skill_block", { skill_name: s.name, content: s.content }))

	return {
		id,
		name: frontmatterString(meta.name, "name", sourcePath, id),
		description: frontmatterString(meta.description, "description", sourcePath, ""),
		temperature: typeof meta.temperature === "number" ? meta.temperature : undefined,
		skills: skillNames,
		systemPrompt: body + skillBlocks.join(""),
	}
}

function frontmatterString(value: unknown, field: string, file: string, defaultValue: string): string {
	if (value === undefined || value === null) return defaultValue
	if (typeof value !== "string") throw new Error(`${field} must be a string in ${file}`)
	return value
}
