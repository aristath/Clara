import type { ShortcodeStatus } from "@clara/shared"
import { shortcodeCall } from "./engine.ts"

export function actionNeedsResult(target: string | undefined, explicit = false): boolean {
	return shortcodeCall("action-needs-result", [target, explicit])
}
export function continueAfterResult(status: ShortcodeStatus, needsResult: boolean): boolean {
	return shortcodeCall("continue-after-result", [status, needsResult])
}
