import { readdirSync, readFileSync, lstatSync } from "node:fs"
import { join } from "node:path"
import { isInnerProfile } from "@clara/shared"
import { appRoot } from "../core/app-root"
import { assertToolAllowed, type ToolPermissionScope } from "../tools/permissions"
import type { PlaybookDefinition } from "$lib/types/playbook"

// These are server implementations of media capabilities, not general shell access.
// Only shipped executable code is trusted; editable recipes remain ordinary data.
const mediaBackends: Record<string, string[]> = {
	"visual-identity": ["generate_image"],
	"generate-clara-image": ["generate_image"],
	"generate-clara-video": ["generate_image", "generate_video"],
}
function executableFiles(directory: string): string[] {
	return readdirSync(directory)
		.filter((name) => /\.(?:[cm]?js|py|sh)$/.test(name))
		.sort()
}
export function assertInnerPlaybookAllowed(playbook: PlaybookDefinition, scope?: ToolPermissionScope): void {
	if (!scope || !isInnerProfile(scope.profile)) return
	if (playbook.runAs && playbook.runAs !== "caller")
		throw new Error("Inner playbooks must retain Clara as their execution user.")
	const visit = (steps: PlaybookDefinition["steps"]): void => {
		for (const step of steps) {
			if (step.type === "shell") assertToolAllowed(scope, "run_shell")
			if (step.type === "tool" && "tool" in step.config) assertToolAllowed(scope, step.config.tool)
			if (step.type === "orchestrator") {
				const capabilities = mediaBackends[playbook.id]
				if (!capabilities || !playbook.playbookDir || step.file !== "playbook.js")
					throw new Error("Arbitrary script playbooks are unavailable to the inner voice.")
				for (const capability of capabilities) assertToolAllowed(scope, capability)
				const shipped = join(appRoot(), "data", "playbooks", playbook.id)
				const files = executableFiles(shipped)
				if (JSON.stringify(files) !== JSON.stringify(executableFiles(playbook.playbookDir)))
					throw new Error("Inner media backend executable files differ from the installed server version.")
				for (const name of files) {
					const path = join(playbook.playbookDir, name)
					if (!lstatSync(path).isFile() || !readFileSync(path).equals(readFileSync(join(shipped, name))))
						throw new Error("Inner media backend code differs from the installed server version.")
				}
			}
			if (step.type === "condition") {
				visit(step.yes)
				visit(step.no)
			}
			if (step.type === "loop" || step.type === "until") visit(step.body)
		}
	}
	visit(playbook.steps)
}
export function innerPlaybookAllowed(playbook: PlaybookDefinition, scope?: ToolPermissionScope): boolean {
	try {
		assertInnerPlaybookAllowed(playbook, scope)
		return true
	} catch {
		return false
	}
}
