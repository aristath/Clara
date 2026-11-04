import { isInnerProfile, isToolAllowed } from "@clara/shared"
import { assertToolAllowed, type ToolPermissionScope } from "../tools/permissions"
import type { PlaybookDefinition } from "$lib/types/playbook"

// These caller-owned workflows retain media tool permissions while their scripts stay editable.
const mediaBackends: Record<string, string[]> = {
	"visual-identity": ["generate_image", "generate_video"],
	"generate-clara-image": ["generate_image", "edit_image"],
	"generate-clara-video": ["generate_image", "generate_video"],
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
				if (!capabilities.some((capability) => isToolAllowed(scope.settings, scope.profile, capability)))
					assertToolAllowed(scope, capabilities[0])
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
