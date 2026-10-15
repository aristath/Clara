import { GLOBAL_PLAYBOOK_USER_ID } from "../core/paths"
import type { PlaybookRun } from "../core/app-store/types"

/** Shared Clara runs are public to profiles; caller-scoped execution stays with its owner/initiator. */
export function playbookRunVisibleToUser(
	run: Pick<PlaybookRun, "runAsUserId" | "triggeringUserId">,
	userId: string,
): boolean {
	return run.runAsUserId === GLOBAL_PLAYBOOK_USER_ID || run.runAsUserId === userId || run.triggeringUserId === userId
}
