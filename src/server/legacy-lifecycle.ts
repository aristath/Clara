import { randomUUID } from "node:crypto"

// This describes only this helper process; Core owns admission and execution.
export const legacyHelperHost = randomUUID()
let ready = false
export function setLegacyHelperReady(value: boolean): void {
	ready = value
}
export function legacyHelperState() {
	return { host: legacyHelperHost, ready }
}
