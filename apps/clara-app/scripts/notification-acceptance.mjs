import { existsSync, readdirSync } from "node:fs"
import { join } from "node:path"
import { parseCopy, readJson } from "../../../src/lib/server/files/records.ts"
import { devicePath } from "../../../src/lib/server/phone-notifications/files.ts"

/** Read-only qualification reader: never opens a second Core writer or repairs files. */
export function notificationRecords(root, device, kind) {
	if (!["items", "events", "commands"].includes(kind)) throw new Error("Invalid notification collection")
	const pending = () =>
		existsSync(join(root, "pending")) &&
		readdirSync(join(root, "pending")).some((name) => /\.json(?:\.bak)?$/.test(name))
	if (pending()) return [] // The acceptance loop waits for a committed view.
	const read = (path) => {
		const copies = []
		for (const suffix of ["", ".bak"])
			try {
				copies.push(parseCopy(readJson(path + suffix)))
			} catch {
				/* Try the redundant copy without modifying it. */
			}
		copies.sort((a, b) => b.revision - a.revision)
		if (!copies.length) throw new Error(`Notification record unreadable: ${path}`)
		if (copies[1]?.revision === copies[0].revision && copies[1].checksum !== copies[0].checksum)
			throw new Error("Conflicting notification copies")
		return copies[0]
	}
	const walk = (directory) =>
		!existsSync(directory)
			? []
			: readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
					if (entry.isSymbolicLink()) throw new Error("Notification qualification refuses symlinks")
					if (entry.isDirectory()) return walk(join(directory, entry.name))
					if (entry.name !== "meta.json") return []
					const meta = read(join(directory, "meta.json"))
					if (meta.value === null) return []
					const body = read(join(directory, "body.json"))
					if (meta.revision !== body.revision) throw new Error("Notification save is still being published")
					return [{ ...meta.value, ...body.value }]
				})
	try {
		const rows = walk(join(root, devicePath(device), kind))
		return pending() ? [] : rows
	} catch (error) {
		if (pending()) return []
		throw error
	}
}

export function notificationAcceptanceMarkdown(id, deviceId, notificationId) {
	return [
		"---",
		`id: ${JSON.stringify(id)}`,
		'name: "Notification acceptance"',
		"enabled: false",
		"schedule: null",
		'runAs: "caller"',
		"---",
		"",
		"--- step",
		'id: "reply"',
		'type: "tool"',
		'tool: "phone_notification_action"',
		"---",
		"",
		"```json",
		JSON.stringify({
			device_id: deviceId,
			notification_id: notificationId,
			action: "invoke",
			action_id: "0",
			input_text: "Approved by Clara",
		}),
		"```",
		"",
	].join("\n")
}
