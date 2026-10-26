import type { ShortcodeStatus } from "@clara/shared"

const quiet = new Set([
	"presence_write",
	"inner_thought_start",
	"inner_thought_return",
	"inner_thought_terminate",
	"generate_speech",
	"play_sfx",
	"stop_sfx",
	"set_status",
	"autonomy_rest",
	"chat_follow_up",
])

/** The harness decides; Clara never supplies an await/callback property. */
export function actionNeedsResult(target: string | undefined, explicit = false): boolean {
	return explicit || !target || !quiet.has(target)
}

export function continueAfterResult(status: ShortcodeStatus, needsResult: boolean): boolean {
	return status === "failed" || status === "unknown" || (status === "completed" && needsResult)
}
