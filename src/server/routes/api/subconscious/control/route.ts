import { error, json, type RequestEvent } from "$lib/server/http-kit"
import { authorizeInspector } from "$lib/server/subconscious/inspector"
import { loadDeviceSettings } from "$lib/server/core/settings"
import {
	DeviceSettingsPublishedError,
	readDeviceSettingsRecord,
	writeDeviceSettingsRecord,
} from "$lib/server/core/device-settings"
import { readJsonBody } from "$lib/server/http"
import { reloadAutonomyTimers } from "$lib/server/autonomy/service"
import { startChatMessageQueue } from "$lib/server/chat/message-queue"

export async function GET(event: RequestEvent) {
	await authorizeInspector(event)
	return json(
		{ enabled: loadDeviceSettings().subconsciousEnabled !== false },
		{ headers: { "Cache-Control": "no-store" } },
	)
}

export async function POST(event: RequestEvent) {
	await authorizeInspector(event)
	const body = await readJsonBody(event.request)
	if (
		!body ||
		typeof body !== "object" ||
		Array.isArray(body) ||
		typeof (body as { enabled?: unknown }).enabled !== "boolean"
	)
		error(400, "enabled must be a boolean")
	const enabled = (body as { enabled: boolean }).enabled
	let saveError: DeviceSettingsPublishedError | undefined
	try {
		writeDeviceSettingsRecord({ ...readDeviceSettingsRecord(), subconsciousEnabled: enabled })
	} catch (failure) {
		if (!(failure instanceof DeviceSettingsPublishedError)) throw failure
		saveError = failure
	}
	await reloadAutonomyTimers()
	if (enabled) startChatMessageQueue()
	if (saveError) error(500, saveError.message)
	return json(
		{ enabled: loadDeviceSettings().subconsciousEnabled !== false },
		{ headers: { "Cache-Control": "no-store" } },
	)
}
