import { join } from "node:path"
import { parseDeviceRegistry, readSecurityFile } from "../../../src/lib/server/core/security-records.ts"

/** Read-only fixture discovery. Never consult the retained SQLite registry. */
export function findPairedPhone(root, label, user, startedAt) {
	const path = join(root, "shared", "paired-devices.json")
	let record
	try {
		record = readSecurityFile(path, parseDeviceRegistry)
	} catch {
		return undefined
	}
	try {
		const backup = readSecurityFile(`${path}.bak`, parseDeviceRegistry)
		if (backup.revision > record.revision) record = backup
	} catch {
		/* The current primary remains usable. */
	}
	return record.devices
		.filter(
			(device) =>
				!device.revoked &&
				device.label === label &&
				device.user === user &&
				(device.created_at >= startedAt || (device.last_seen !== null && device.last_seen >= startedAt)),
		)
		.sort((a, b) => Math.max(b.created_at, b.last_seen ?? 0) - Math.max(a.created_at, a.last_seen ?? 0))[0]?.pubkey
}
