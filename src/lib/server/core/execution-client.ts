import { join } from "node:path"
import { appRoot } from "./app-root.ts"
import { CLARA_DIR } from "./paths.ts"
import { currentUserId } from "./users.ts"
import { createGoQuery } from "./go-engine.ts"
import { encodeGoValues } from "./go-values.ts"

// A data-only client of the sole native lifetime. It neither creates an owner
// nor retains application state when its replaceable transport disconnects.
export const executionTransport = createGoQuery(
	() => JSON.stringify({ socketPath: join(CLARA_DIR, "execution.sock"), path: "/_clara/effects" }),
	() => join(appRoot(), "scripts/core-owner-client.mjs"),
)

export function executionEffect<T>(action: string, args?: unknown): T {
	return executionTransport<T>(encodeGoValues({ action, userId: currentUserId(), args }))
}

export async function executionEffectAsync<T>(action: string, args?: unknown, signal?: AbortSignal): Promise<T> {
	return executionTransport.async<T>(encodeGoValues({ action, userId: currentUserId(), args }), signal)
}
