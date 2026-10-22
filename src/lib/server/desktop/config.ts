import { readFileSync } from "node:fs"
import { join } from "node:path"
import { SHARED_DIR } from "../core/paths"

export interface DesktopConfig {
	allowedUserIds: string[]
	username: string
	password: string
	hostname: string
	port: number
	guacdPort: number
}

/** Credentials are operator-managed and never returned through an API. */
export function desktopConfig(userId: string): DesktopConfig | null {
	try {
		const value = JSON.parse(readFileSync(join(SHARED_DIR, "desktop.json"), "utf8")) as Partial<DesktopConfig>
		if (!Array.isArray(value.allowedUserIds) || !value.allowedUserIds.includes(userId)) return null
		if (
			typeof value.username !== "string" ||
			!value.username ||
			typeof value.password !== "string" ||
			!value.password
		)
			return null
		if (value.hostname !== "127.0.0.1" || !validPort(value.port) || !validPort(value.guacdPort)) return null
		return value as DesktopConfig
	} catch {
		return null
	}
}
function validPort(value: unknown): value is number {
	return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 65535
}
