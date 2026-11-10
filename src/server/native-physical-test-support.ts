import { CLARA_DIR } from "../lib/server/core/paths"
import { executionEffectAsync } from "../lib/server/core/execution-client"
import { encodeGoValues } from "../lib/server/core/go-values"
import { enableTestCoreEffects } from "./test-core-owner"

// Former leaf-adapter assertions now cross the real native receipt owner. The
// controlled device/provider implementation remains below that boundary.
export async function jobProviderEffect(args: Record<string, unknown>): Promise<Record<string, unknown>> {
	if (args.command === "start") await enableTestCoreEffects(CLARA_DIR)
	return encodeGoValues(await executionEffectAsync<Record<string, unknown>>("jobProvider", args))
}
