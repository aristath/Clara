import { soundCall } from "./sounds-engine"
export function soundLoopDuration(value?: unknown): number {
	return soundCall("duration", value === undefined ? {} : { value })
}
