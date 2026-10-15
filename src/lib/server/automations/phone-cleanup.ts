import { getAppHandle } from "../core/app-store"
import { revokeAutomationLocalGrantsForDevice } from "./local-grants"
import { purgePhoneAutomationObservationsForDevice } from "./event-outbox"
import { automationPhoneDatabase } from "./phone-store"
import type { AutomationStore } from "./store"
import { persistAutomation } from "./files"
import { purgeAutomationEventObservations, purgeAutomationHealthObservations } from "./event-outbox"
interface Cleanup {
	id: string
	kind: "phone-cleanup"
	key: string
	device: string
	categories: string[]
	types: string[] | null
	createdAt: number
	state: "prepared" | "returned"
	result: Record<string, unknown> | null
}
interface Ack {
	ok: true
	ref: Record<string, unknown>
	automationCleanupPending?: true
}
/** Phone deletion and its proof commit together in the phone owner's transaction. */
export async function automationPhoneCleanup(
	store: AutomationStore,
	key: string,
	device: string,
	categories: string[],
	types: string[] | null,
	source: () => Record<string, unknown>,
): Promise<Ack> {
	const id = `cleanup:${key}`
	let item = store.files.read<Cleanup>("effects", id)
	if (!item) {
		item = {
			id,
			kind: "phone-cleanup",
			key,
			device,
			categories,
			types,
			createdAt: Date.now(),
			state: "prepared",
			result: null,
		}
		await persistAutomation(() =>
			store.files.put("effects", id, item as unknown as Record<string, unknown>, ["result"]),
		)
	}
	const db = automationPhoneDatabase(store)
	db.transaction(() => {
		const row = db.prepare("SELECT ack_json FROM write_keys WHERE idem_key=?").get(key) as
			| { ack_json: string }
			| undefined
		if (row && row.ack_json !== "null") return
		const result: Ack = { ok: true, ref: source(), automationCleanupPending: true }
		db.prepare(
			"INSERT INTO write_keys(idem_key,created_at,ack_json) VALUES(?,?,?) ON CONFLICT(idem_key) DO UPDATE SET ack_json=excluded.ack_json",
		).run(key, item.createdAt, JSON.stringify(result))
	})()
	const result = await persistAutomation(() => finishCleanup(store, item))
	if (!result) throw new Error("Phone deletion has no committed proof")
	return result
}
function finishCleanup(store: AutomationStore, item: Cleanup): Ack | null {
	const db = automationPhoneDatabase(store)
	if (item.state === "returned" && item.result) {
		const result = item.result as unknown as Ack
		db.prepare("UPDATE write_keys SET ack_json=? WHERE idem_key=? AND ack_json<>?").run(
			JSON.stringify(result),
			item.key,
			JSON.stringify(result),
		)
		return result
	}
	const row = db.prepare("SELECT ack_json FROM write_keys WHERE idem_key=?").get(item.key) as
		| { ack_json: string }
		| undefined
	if (!row || row.ack_json === "null") return null // No committed source proof: wait for the caller's retry.
	const ack = JSON.parse(row.ack_json) as Ack
	if (!ack.automationCleanupPending) return ack
	const result = store.atomic(() => {
		const count = item.types
			? purgeAutomationHealthObservations(store, item.device, new Set(item.types))
			: item.categories.length
				? purgeAutomationEventObservations(store, item.device, new Set(item.categories))
				: 0
		const result: Ack = { ok: true, ref: { ...ack.ref, automationEvents: count } }
		store.files.put("effects", item.id, { ...item, state: "returned", result }, ["result"])
		return result
	})
	db.prepare("UPDATE write_keys SET ack_json=? WHERE idem_key=? AND ack_json<>?").run(
		JSON.stringify(result),
		item.key,
		JSON.stringify(result),
	)
	return result
}
export function recoverAutomationPhoneCleanups(store: AutomationStore) {
	for (const meta of store.files.metadata("effects"))
		if (meta.kind === "phone-cleanup")
			try {
				const item = store.files.read<Cleanup>("effects", meta.id)
				if (item) {
					finishCleanup(store, item)
					if (item.state === "returned" && item.createdAt < Date.now() - 86400000)
						store.files.remove("effects", item.id)
				}
			} catch (error) {
				console.warn("Automation privacy cleanup deferred", meta.id, error)
			}
}

export function prepareAutomationDeviceRevoke(store: AutomationStore, device: string, at = Date.now()) {
	const id = `revoke:${device}`
	if (!store.files.read("effects", id)) store.files.put("effects", id, { id, kind: "device-revoke", device, at })
}
export function finishAutomationDeviceRevoke(store: AutomationStore, device: string) {
	const id = `revoke:${device}`,
		intent = store.files.read<{ at: number }>("effects", id)
	if (!intent) return
	store.atomic(() => {
		purgePhoneAutomationObservationsForDevice(store, device)
		revokeAutomationLocalGrantsForDevice(store, device, intent.at)
		store.files.remove("effects", id)
	})
}
export function recoverAutomationDeviceRevocations(store: AutomationStore) {
	for (const meta of store.files.metadata("effects"))
		if (meta.kind === "device-revoke") {
			const revoked = getAppHandle()
				.listDevices(store.userId)
				.some((device) => device.pubkey === meta.device && device.revoked)
			if (revoked) finishAutomationDeviceRevoke(store, String(meta.device))
		}
}
