import { createHash } from "node:crypto"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import type { PlaybookDefinition } from "$lib/types/playbook"
import { validatePlaybookDefinition } from "./validation"

function folderSources(dir: string, prefix = ""): [string, string][] {
	const files: [string, string][] = []
	const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
		a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
	)
	for (const entry of entries) {
		if (entry.name.startsWith(".")) continue
		const name = prefix + entry.name
		const path = join(dir, entry.name)
		if (entry.isDirectory()) files.push(...folderSources(path, name + "/"))
		else if (entry.isFile() && /\.(?:js|mjs|cjs|py|sh|md)$/i.test(entry.name))
			files.push([name, createHash("sha256").update(readFileSync(path)).digest("hex")])
	}
	return files
}

export function playbookContentHash(playbook: PlaybookDefinition): string {
	const normalized = validatePlaybookDefinition(playbook)
	const executionContent = {
		id: normalized.id,
		cwd: normalized.cwd,
		steps: normalized.steps,
		...(normalized.runAs === "caller" ? { runAs: normalized.runAs } : {}),
		...(normalized.verbatimInputs?.length ? { verbatimInputs: [...normalized.verbatimInputs].sort() } : {}),
		...(normalized.playbookDir ? { sources: folderSources(normalized.playbookDir) } : {}),
	}
	const digest = createHash("sha256").update(JSON.stringify(executionContent)).digest("hex")
	return `sha256:${digest}`
}
