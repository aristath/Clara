import { toolPolicy } from "./tool-policy"

export function sessionAdvancedToolsEnabled(sessionId: string | undefined): boolean {
	return toolPolicy("advanced", undefined, { sessionId })
}
