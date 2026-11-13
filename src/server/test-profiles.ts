import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { UserProfile } from "$lib/types/user"
import { requireUnownedTestRoot } from "./test-go-host"

/** Offline fixture input, before the real application owner starts. */
export function seedProfiles(claraDirectory: string, profiles: UserProfile[]): void {
	requireUnownedTestRoot(claraDirectory)
	const shared = join(claraDirectory, "shared")
	mkdirSync(shared, { recursive: true })
	writeFileSync(join(shared, "users.json"), JSON.stringify({ users: profiles }))
}
