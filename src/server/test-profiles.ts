import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { UserProfile } from "$lib/types/user"

/** Offline fixture input, before the real application owner starts. */
export async function seedProfiles(profiles: UserProfile[]): Promise<void> {
	const { CLARA_DIR, SHARED_DIR } = await import("$lib/server/core/paths")
	if (existsSync(join(CLARA_DIR, "core.sock"))) throw new Error("Seed profiles before starting the fixture owner")
	mkdirSync(SHARED_DIR, { recursive: true })
	writeFileSync(join(SHARED_DIR, "users.json"), JSON.stringify({ users: profiles }))
}
