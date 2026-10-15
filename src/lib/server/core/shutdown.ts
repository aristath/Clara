/** Distinguishes service shutdown from an explicit user cancellation. */
export class RuntimeShutdownError extends Error {
	constructor() {
		super("Service shutting down; retain accepted work for recovery")
		this.name = "AbortError"
	}
}
