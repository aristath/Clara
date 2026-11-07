import { toolPolicy } from "../chat/tool-policy"
import type { ToolPermissionScope } from "../tools/permissions"
import type { PlaybookDefinition } from "$lib/types/playbook"

export function assertInnerPlaybookAllowed(playbook: PlaybookDefinition, scope?: ToolPermissionScope): void {
	toolPolicy("authorize-playbook", scope, { playbook })
}
export function innerPlaybookAllowed(playbook: PlaybookDefinition, scope?: ToolPermissionScope): boolean {
	try {
		assertInnerPlaybookAllowed(playbook, scope)
		return true
	} catch {
		return false
	}
}
