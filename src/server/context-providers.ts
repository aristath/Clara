import { legacyHelperState } from "./legacy-lifecycle"
/** Reads from providers still owned by the retained execution/services host. */
export function contextProvider(args: Record<string, unknown>, _signal?: AbortSignal): unknown {
	switch (args.provider) {
		case "legacy-lifecycle":
			return legacyHelperState()
		default:
			throw new Error("Unknown context provider")
	}
}
