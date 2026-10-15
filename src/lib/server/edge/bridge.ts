import {
	automationPhoneCleanup,
	prepareAutomationDeviceRevoke,
	finishAutomationDeviceRevoke,
} from "../automations/phone-cleanup"
import { persistAutomation } from "../automations/files"
import { automationPipeWrite, readAutomationReceipt, isAutomationStorageFailure } from "../automations/pipe-receipts"
import { chatStore } from "../chat/file-store"
/**
 * Pipe bridge (M3) — dispatches pipe `write` ops into the core, in-process.
 *
 * The pipe edge and the core share a process, so the bridge calls the same
 * functions the HTTP routes do (inside `runWithUserContext(device.user)`,
 * which is the user-scoping guarantee; the pipe handshake already proved the
 * user's PIN). This keeps one code path for all clients — web, future web
 * rebuild, phone — and no loopback HTTP hop.
 *
 * Exactly-once (SPEC §7): `idemKey` is checked against the user DB's
 * write_keys table BEFORE dispatch; duplicates replay the stored ack.
 */

import type { PipeWriteOp } from "@clara/pipe"
import { errorMessage } from "@clara/shared"
import { isDeepStrictEqual } from "node:util"
import { DELETE as stopChat } from "../../../server/routes/api/chat/route"
import { POST as indexEmbeddings } from "../../../server/routes/api/chat-embeddings/index/route"
import { PUT as saveIdentity } from "../../../server/routes/api/identity/route"
import { POST as restoreIdentity } from "../../../server/routes/api/identity/restore/route"
import { DELETE as clearReaction } from "../../../server/routes/api/messages/[id]/reaction/route"
import { POST as createMemory } from "../../../server/routes/api/memory/memories/route"
import { DELETE as deleteMemory, PATCH as updateMemory } from "../../../server/routes/api/memory/memories/[id]/route"
import { POST as reinforceMemory } from "../../../server/routes/api/memory/memories/[id]/reinforce/route"
import { POST as createSession } from "../../../server/routes/api/sessions/route"
import { DELETE as clearSession, PUT as replaceSession } from "../../../server/routes/api/sessions/[id]/messages/route"
import { POST as compactSession } from "../../../server/routes/api/sessions/[id]/compact/route"
import { POST as createSkill } from "../../../server/routes/api/skills/route"
import { DELETE as deleteSkill, PUT as updateSkill } from "../../../server/routes/api/skills/[id]/route"
import { POST as updateStatus } from "../../../server/routes/api/status/route"
import { PUT as updateProfile } from "../../../server/routes/api/users/me/route"
import { POST as fileAction } from "../../../server/routes/api/files/route"
import { PUT as writeFile } from "../../../server/routes/api/files/content/route"
import { runWithUserContext } from "$lib/server/core/users"
import { isHttpError, type Cookies, type RequestEvent, type RequestHandler } from "$lib/server/http-kit"
import {
	releasePendingWriteKey,
	checkWriteKey,
	lookupWriteKey,
	pipeWriteKey,
	recordWriteAck,
} from "$lib/server/sync/write-keys"
import { getUserStateHandle } from "$lib/server/core/user-db"
import { getAppHandle } from "$lib/server/core/app-store"
import { readIdentity } from "$lib/server/core/identity"
import { loadSettings } from "$lib/server/core/settings"
import { deepMerge } from "$lib/server/core/overlay"
import { PUT as updateSession } from "../../../server/routes/api/sessions/[id]/route"
import { POST as saveDeviceSettings } from "../../../server/routes/api/settings/device/route"
import { POST as saveUserPreferences } from "../../../server/routes/api/settings/user-preferences/route"
import {
	getChatSession,
	createChatSession,
	deleteChatSession,
	appendChatMessage,
	loadChatMessages,
	updateChatSession,
	chatSessionIsLocked,
} from "$lib/server/chat/sessions"
import {
	cleanupRecentChatRuns,
	getSteerableChatRun,
	hasRunningChatRun,
	startPersistentChatRun,
} from "$lib/server/chat/runner"
import { getTodoHandle } from "$lib/server/todos/store"
import { getEventHandle } from "$lib/server/events/store"
import { displayText, normalizeContent } from "$lib/types/chat"
import { enqueueSteer } from "$lib/server/chat/run-state"
import { applyMobileMcpMutation } from "./mobile-settings"
import { acknowledgeMobileNotifications } from "$lib/server/notifications/store"
import {
	configurePhoneNotificationHistory,
	purgePhoneNotificationHistory,
	purgePhoneNotificationsForDevice,
	removePhoneNotification,
	upsertPhoneNotification,
} from "$lib/server/phone-notifications/store"
import { completePhoneNotificationCommand } from "$lib/server/phone-notifications/commands"
import {
	acknowledgePhoneDeviceCommand,
	cancelPhoneDeviceCommandsForDevice,
	completePhoneDeviceCommand,
} from "$lib/server/phone-device/commands"
import {
	purgePhoneAccessibilityAudit,
	upsertPhoneAccessibilityAudit,
} from "$lib/server/phone-device/accessibility-audit"
import { configurePhoneCalendars } from "$lib/server/phone-calendar/store"
import {
	completePhoneCalendarWrite,
	demotePhoneCalendarLink,
	detachPhoneCalendarLink,
	linkClaraEventToPhoneCalendar,
	movePhoneCalendarLink,
	promotePhoneCalendarLink,
	purgePhoneCalendarData,
	removePhoneCalendarEvent,
	resolvePhoneCalendarConflict,
	upsertPhoneCalendarEvent,
} from "$lib/server/phone-calendar/sync"
import {
	applyPhoneContactChanges,
	beginPhoneContactScan,
	configurePhoneContacts,
	finishPhoneContactScan,
	purgePhoneContactsForDevice,
	upsertPhoneContactBatch,
} from "$lib/server/phone-contacts/store"
import {
	configurePhoneContext,
	purgePhoneContext,
	removePhonePlace,
	upsertPhoneContextObservations,
	upsertPhonePlace,
	purgePhoneContextForDevice,
} from "$lib/server/phone-context/store"
import {
	configurePhoneHealth,
	purgePhoneHealth,
	purgePhoneHealthForDevice,
	upsertPhoneHealthBatch,
} from "$lib/server/phone-health/store"
import { enqueuePhoneAutomationEventBatch } from "$lib/server/automations/phone-events"
import { settleAutomationRunForPhoneCommand } from "$lib/server/automations/phone-command-runs"
import { getAutomationStore } from "$lib/server/automations/store"
import {
	claimAutomationLocalExecution,
	recordAutomationLocalRun,
	releaseAutomationLocalExecution,
} from "$lib/server/automations/local-execution"
import { requestAutomationScheduleRefresh } from "$lib/server/automations/reschedule-signal"
import {
	androidAutomationActor,
	archivePipeAutomationRule,
	createPipeAutomationRule,
	decidePipeAutomationRun,
	updatePipeAutomationRule,
} from "$lib/server/automations/pipe-management"

export interface WriteResult {
	ok: boolean
	ref?: Record<string, unknown>
	error?: string
	/** True when the app should retry the same idemKey after a backoff. */
	retryable?: boolean
}

function str(value: unknown): string | null {
	return typeof value === "string" && value.length > 0 ? value : null
}

function num(value: unknown): number | null {
	return typeof value === "number" && Number.isSafeInteger(value) ? value : null
}

function jsonObj(value: unknown): Record<string, unknown> | null {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null
}

/** Validate the write idemKey contract: app-generated unique key (16-64 alphanumerics/dashes). */
function validIdemKey(value: unknown): value is string {
	return typeof value === "string" && /^[0-9a-zA-Z-]{16,64}$/.test(value)
}

const emptyCookies: Cookies = {
	get: () => undefined,
	set: () => undefined,
	delete: () => undefined,
}

interface RouteWriteOptions {
	params?: Record<string, string>
	query?: Record<string, string | number | boolean | undefined>
	body?: Record<string, unknown>
}

async function routeWrite(
	handler: RequestHandler,
	userId: string,
	options: RouteWriteOptions = {},
): Promise<WriteResult> {
	const url = new URL("https://clara.local/")
	for (const [key, value] of Object.entries(options.query ?? {})) {
		if (value !== undefined) url.searchParams.set(key, String(value))
	}
	const request = new Request(url, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(options.body ?? {}),
	})
	const event: RequestEvent = {
		request,
		url,
		params: options.params ?? {},
		locals: { userId },
		cookies: emptyCookies,
	}
	const response = await handler(event)
	if (!response.ok) {
		return { ok: false, error: `http_${response.status}`, retryable: response.status >= 500 }
	}
	if (response.status === 204) return { ok: true }
	const contentType = response.headers.get("content-type") ?? ""
	if (!contentType.includes("application/json")) return { ok: true }
	const value = (await response.json()) as unknown
	return { ok: true, ref: isObject(value) ? value : { value } }
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
}

function requiredString(payload: Record<string, unknown>, key: string): string {
	const value = str(payload[key])
	if (!value) throw new Error(`${key}_required`)
	return value
}

function optionalString(value: unknown): string | undefined {
	return typeof value === "string" ? value : undefined
}

function requiredInt(payload: Record<string, unknown>, key: string): number {
	const value = num(payload[key])
	if (value === null) throw new Error(`${key}_required`)
	return value
}

function without(payload: Record<string, unknown>, key: string): Record<string, unknown> {
	const copy = { ...payload }
	delete copy[key]
	return copy
}

function oneOf(payload: Record<string, unknown>, ...keys: string[]): Record<string, string> {
	for (const key of keys) {
		const value = str(payload[key])
		if (value) return { [key]: value }
	}
	throw new Error(`${keys.join("_or_")}_required`)
}

/**
 * Check idempotency, dispatch, record. Returns the ack fields.
 * `userId` is the paired user (verified by PIN at pairing).
 */
export async function dispatchPipeWrite(
	userId: string,
	op: PipeWriteOp,
	payload: Record<string, unknown>,
	idemKey: string,
	devicePubkey?: string,
): Promise<WriteResult> {
	if (!validIdemKey(idemKey)) {
		return { ok: false, error: "invalid_idem_key" }
	}
	return runWithUserContext(userId, async () => {
		const writeKey = pipeWriteKey(op, idemKey, devicePubkey)
		if (op.startsWith("automation.")) {
			const store = getAutomationStore(),
				hit = lookupWriteKey(writeKey)
			if (hit.seen && hit.ack) return hit.ack as WriteResult
			const receipt = await persistAutomation(() => readAutomationReceipt<WriteResult>(store, writeKey))
			if (hit.seen && !receipt) return { ok: false, error: "idempotency_replay_corrupt", retryable: true }
			const synchronous = !op.startsWith("automation.run.")
			try {
				return await automationPipeWrite(
					store,
					writeKey,
					synchronous,
					(replay) => {
						if (synchronous) return runAutomationFileOp(userId, op, payload, devicePubkey)
						return dispatchOp(userId, op, payload, devicePubkey, replay)
					},
					() => {
						checkWriteKey(writeKey)
					},
					(result) => recordWriteAck(writeKey, result),
					(err) => automationWriteError(err),
				)
			} catch (error) {
				if (isAutomationStorageFailure(error))
					return { ok: false, error: "automation_storage_unavailable", retryable: true }
				throw error
			}
		}

		if (
			devicePubkey &&
			(op === "phone.notification.purge" || op === "phone.context.purge" || op === "phone.health.purge")
		) {
			const store = getAutomationStore(),
				db = getUserStateHandle().db
			const categories =
				op === "phone.notification.purge"
					? ["notifications"]
					: op === "phone.health.purge"
						? ["health"]
						: payload.scope === "all"
							? ["location", "activity", "device_state"]
							: ["location", "activity", "device_state"].includes(String(payload.scope))
								? [String(payload.scope)]
								: []
			const types =
				op === "phone.health.purge" && payload.scope === "types" && Array.isArray(payload.types)
					? payload.types.filter((type): type is string => typeof type === "string")
					: null
			try {
				return await automationPhoneCleanup(store, writeKey, devicePubkey, categories, types, () =>
					op === "phone.notification.purge"
						? purgePhoneNotificationHistory(payload, devicePubkey, db)
						: op === "phone.context.purge"
							? purgePhoneContext(payload, devicePubkey, db)
							: purgePhoneHealth(payload, devicePubkey, db),
				)
			} catch (error) {
				return automationWriteError(error)
			}
		}
		const hit = checkWriteKey(writeKey)
		if (hit.seen) {
			const replayed = hit.ack as WriteResult | null
			if (replayed && typeof replayed === "object") return replayed
			return { ok: false, error: "idempotency_replay_corrupt", retryable: true }
		}
		const result = await dispatchOp(userId, op, payload, devicePubkey)
		if (op === "notification.ack" && !result.ok && result.retryable) releasePendingWriteKey(writeKey)
		else recordWriteAck(writeKey, result)
		return result
	})
}

function automationWriteError(err: unknown): WriteResult {
	const message = isHttpError(err) ? errorMessage(err.body) : err instanceof Error ? err.message : String(err)
	return {
		ok: false,
		error:
			message
				.toLowerCase()
				.replace(/[^a-z0-9]+/g, "_")
				.slice(0, 60) || "error",
		retryable: isAutomationStorageFailure(err) || (isHttpError(err) ? err.status >= 500 : false),
	}
}
async function dispatchOp(
	userId: string,
	op: PipeWriteOp,
	payload: Record<string, unknown>,
	devicePubkey?: string,
	replayAutomation = false,
): Promise<WriteResult> {
	try {
		return await runOp(userId, op, payload, devicePubkey, replayAutomation)
	} catch (err) {
		const message = isHttpError(err) ? errorMessage(err.body) : err instanceof Error ? err.message : String(err)
		return {
			ok: false,
			error:
				message
					.toLowerCase()
					.replace(/[^a-z0-9]+/g, "_")
					.slice(0, 60) || "error",
			retryable: isAutomationStorageFailure(err) || (isHttpError(err) ? err.status >= 500 : false),
		}
	}
}

function runAutomationFileOp(
	userId: string,
	op: PipeWriteOp,
	payload: Record<string, unknown>,
	devicePubkey?: string,
): WriteResult {
	switch (op) {
		case "automation.rule.create": {
			if (!devicePubkey) return { ok: false, error: "device_identity_required" }
			const rule = createPipeAutomationRule(
				payload,
				devicePubkey,
				androidAutomationActor(userId, devicePubkey),
				getAutomationStore(),
			)
			return { ok: true, ref: { rule } }
		}
		case "automation.rule.update": {
			if (!devicePubkey) return { ok: false, error: "device_identity_required" }
			const rule = updatePipeAutomationRule(payload, devicePubkey, getAutomationStore())
			return { ok: true, ref: { rule } }
		}
		case "automation.rule.archive":
		case "automation.rule.restore": {
			if (!devicePubkey) return { ok: false, error: "device_identity_required" }
			const rule = archivePipeAutomationRule(
				payload,
				devicePubkey,
				getAutomationStore(),
				op === "automation.rule.restore",
			)
			return { ok: true, ref: { rule } }
		}
		case "automation.event.batch": {
			if (!devicePubkey) return { ok: false, error: "device_identity_required" }
			return {
				ok: true,
				ref: {
					...enqueuePhoneAutomationEventBatch(payload, devicePubkey, Date.now(), getAutomationStore()),
				},
			}
		}
		case "automation.local.claim": {
			if (!devicePubkey) return { ok: false, error: "device_identity_required" }
			const grant = claimAutomationLocalExecution(payload, devicePubkey, getAutomationStore())
			requestAutomationScheduleRefresh()
			return {
				ok: true,
				ref: {
					grant_id: grant.id,
					rule_id: grant.ruleId,
					rule_revision: grant.ruleRevision,
					rule_digest: grant.ruleDigest,
					issued_at: grant.issuedAt,
				},
			}
		}
		case "automation.local.release": {
			if (!devicePubkey) return { ok: false, error: "device_identity_required" }
			const released = releaseAutomationLocalExecution(payload, devicePubkey, getAutomationStore())
			requestAutomationScheduleRefresh()
			return { ok: true, ref: { released } }
		}
		case "automation.local.run": {
			if (!devicePubkey) return { ok: false, error: "device_identity_required" }
			const recorded = recordAutomationLocalRun(payload, devicePubkey, getAutomationStore())
			return {
				ok: true,
				ref: { run_id: recorded.run.id, status: recorded.run.status, duplicate: recorded.duplicate },
			}
		}
		default:
			throw new Error("automation_operation_invalid")
	}
}

async function runOp(
	userId: string,
	op: PipeWriteOp,
	payload: Record<string, unknown>,
	devicePubkey?: string,
	replayAutomation = false,
): Promise<WriteResult> {
	switch (op) {
		case "chat.send":
			return chatSend(payload)
		case "chat.steer":
			return chatSteer(payload)
		case "chat.stop":
			return routeWrite(stopChat, userId, { query: oneOf(payload, "sessionId", "runId") })
		case "message.react":
			return messageReact(payload)
		case "message.reaction.clear":
			return routeWrite(clearReaction, userId, { params: { id: String(requiredInt(payload, "messageId")) } })
		case "session.create":
			return routeWrite(createSession, userId, { body: { name: optionalString(payload.name) } })
		case "session.rename":
			return sessionRename(payload)
		case "session.voice":
			return routeWrite(updateSession, userId, {
				params: { id: requiredString(payload, "sessionId") },
				body: { listening_mode: payload.listening_mode },
			})
		case "session.agent":
			return sessionAgent(payload)
		case "session.archive":
			return sessionArchive(payload)
		case "session.delete":
			return sessionDelete(payload)
		case "session.clear":
			return routeWrite(clearSession, userId, { params: { id: requiredString(payload, "sessionId") } })
		case "session.replace":
			return routeWrite(replaceSession, userId, {
				params: { id: requiredString(payload, "sessionId") },
				body: { messages: payload.messages, expectedLastMessageId: payload.expectedLastMessageId },
			})
		case "session.compact":
			return routeWrite(compactSession, userId, { params: { id: requiredString(payload, "sessionId") } })
		case "todo.create":
			return todoCreate(payload, devicePubkey)
		case "todo.update":
			return todoUpdate(payload, devicePubkey)
		case "todo.delete":
			return todoDelete(payload, devicePubkey)
		case "event.create":
			return eventCreate(payload, devicePubkey)
		case "event.update":
			return eventUpdate(payload, devicePubkey)
		case "event.delete":
			return eventDelete(payload, devicePubkey)
		case "profile.update":
			return routeWrite(updateProfile, userId, { body: payload })
		case "identity.update": {
			// Older APKs saved both documents without revision fields. Preserve that phone-only contract.
			const legacy =
				!("expectedVersions" in payload) && typeof payload.soul === "string" && typeof payload.user === "string"
			const body = legacy
				? {
						...payload,
						expectedVersions: {
							soul: readIdentity("soul")?.version ?? 0,
							user: readIdentity("user")?.version ?? 0,
						},
					}
				: payload
			return routeWrite(saveIdentity, userId, { body })
		}
		case "identity.restore": {
			const target = payload.target
			const legacy = !("expectedVersion" in payload) && (target === "soul" || target === "user")
			const body = legacy ? { ...payload, expectedVersion: readIdentity(target)?.version ?? 0 } : payload
			return routeWrite(restoreIdentity, userId, { body })
		}
		case "skill.create":
			return routeWrite(createSkill, userId, { body: payload })
		case "skill.update":
			return routeWrite(updateSkill, userId, {
				params: { id: requiredString(payload, "id") },
				body: without(payload, "id"),
			})
		case "skill.delete":
			return routeWrite(deleteSkill, userId, { params: { id: requiredString(payload, "id") } })
		case "skill.reset":
			return routeWrite(deleteSkill, userId, {
				params: { id: requiredString(payload, "id") },
				query: { reset: 1 },
			})
		case "settings.update":
			return settingsUpdate(userId, payload)
		case "status.update":
			return routeWrite(updateStatus, userId, { body: payload })
		case "automation.run.approve":
		case "automation.run.deny":
		case "automation.run.cancel": {
			if (!devicePubkey) return { ok: false, error: "device_identity_required" }
			const decision = op.slice("automation.run.".length) as "approve" | "deny" | "cancel"
			const run = await decidePipeAutomationRun(
				payload,
				devicePubkey,
				androidAutomationActor(userId, devicePubkey),
				getAutomationStore(),
				decision,
				{},
				replayAutomation,
			)
			return { ok: true, ref: { run } }
		}
		case "notification.ack": {
			if (!devicePubkey) return { ok: false, error: "device_identity_required" }
			const ids = Array.isArray(payload.ids)
				? payload.ids.filter((id): id is number => Number.isSafeInteger(id))
				: []
			if (ids.length === 0 || ids.length > 200) return { ok: false, error: "notification_ids_required" }
			try {
				return { ok: true, ref: { acknowledged: acknowledgeMobileNotifications(devicePubkey, ids) } }
			} catch {
				return { ok: false, error: "notification_storage_unavailable", retryable: true }
			}
		}
		case "phone.notification.upsert": {
			if (!devicePubkey) return { ok: false, error: "device_identity_required" }
			const row = upsertPhoneNotification(payload, devicePubkey)
			return { ok: true, ref: { id: row.id, active: row.active === 1, updatedAt: row.updated_at } }
		}
		case "phone.notification.remove": {
			if (!devicePubkey) return { ok: false, error: "device_identity_required" }
			return { ok: true, ref: { id: payload.id, removed: removePhoneNotification(payload, devicePubkey) } }
		}
		case "phone.notification.configure": {
			if (!devicePubkey) return { ok: false, error: "device_identity_required" }
			return { ok: true, ref: configurePhoneNotificationHistory(payload, devicePubkey) }
		}
		case "phone.notification.purge": {
			if (!devicePubkey) return { ok: false, error: "device_identity_required" }
			return { ok: true, ref: purgePhoneNotificationHistory(payload, devicePubkey) }
		}
		case "phone.notification.command.result": {
			if (!devicePubkey) return { ok: false, error: "device_identity_required" }
			return {
				ok: true,
				ref: { completed: completePhoneNotificationCommand(payload, devicePubkey) },
			}
		}
		case "phone.device.command.result": {
			if (!devicePubkey) return { ok: false, error: "device_identity_required" }
			const handle = getUserStateHandle()
			const completed = completePhoneDeviceCommand(payload, devicePubkey, Date.now(), handle.db)
			const run =
				completed && typeof payload.id === "string"
					? await persistAutomation(() =>
							settleAutomationRunForPhoneCommand(String(payload.id), getAutomationStore(), handle.db),
						)
					: null
			return {
				ok: true,
				ref: { completed, ...(run ? { automation_run_id: run.id, automation_run_status: run.status } : {}) },
			}
		}
		case "phone.device.command.ack": {
			if (!devicePubkey) return { ok: false, error: "device_identity_required" }
			return {
				ok: true,
				ref: { acknowledged: acknowledgePhoneDeviceCommand(payload, devicePubkey) },
			}
		}
		case "phone.accessibility.audit": {
			if (!devicePubkey) return { ok: false, error: "device_identity_required" }
			const row = upsertPhoneAccessibilityAudit(payload, devicePubkey)
			return { ok: true, ref: { event_id: row.event_id, command_id: row.command_id } }
		}
		case "phone.accessibility.purge": {
			if (!devicePubkey) return { ok: false, error: "device_identity_required" }
			return { ok: true, ref: purgePhoneAccessibilityAudit(payload, devicePubkey) }
		}
		case "phone.calendar.configure": {
			if (!devicePubkey) return { ok: false, error: "device_identity_required" }
			const calendars = Array.isArray(payload.calendars) ? payload.calendars.map(jsonObj) : []
			if (!Array.isArray(payload.calendars) || calendars.some((calendar) => calendar === null)) {
				return { ok: false, error: "calendar_list_invalid" }
			}
			const configured = configurePhoneCalendars(devicePubkey, calendars as Record<string, unknown>[])
			return {
				ok: true,
				ref: {
					available: configured.filter((calendar) => calendar.available).length,
					selected: configured.filter((calendar) => calendar.available && calendar.selected).length,
				},
			}
		}
		case "phone.calendar.purge": {
			if (!devicePubkey) return { ok: false, error: "device_identity_required" }
			return { ok: true, ref: purgePhoneCalendarData(payload, devicePubkey) }
		}
		case "phone.calendar.event.upsert": {
			if (!devicePubkey) return { ok: false, error: "device_identity_required" }
			const event = jsonObj(payload.event)
			if (!event) return { ok: false, error: "calendar_event_invalid" }
			const link = upsertPhoneCalendarEvent({
				devicePubkey,
				providerCalendarId: requiredString(payload, "provider_calendar_id"),
				event,
			})
			return { ok: true, ref: { linkId: link.id, eventId: link.entity_id, state: link.state } }
		}
		case "phone.calendar.event.remove": {
			if (!devicePubkey) return { ok: false, error: "device_identity_required" }
			return {
				ok: true,
				ref: removePhoneCalendarEvent({
					devicePubkey,
					providerCalendarId: requiredString(payload, "provider_calendar_id"),
					providerEventId: requiredString(payload, "provider_event_id"),
				}),
			}
		}
		case "phone.calendar.write.result": {
			if (!devicePubkey) return { ok: false, error: "device_identity_required" }
			const action = requiredString(payload, "action")
			if (action !== "create" && action !== "update" && action !== "delete") {
				return { ok: false, error: "calendar_write_action_invalid" }
			}
			return {
				ok: true,
				ref: {
					completed: completePhoneCalendarWrite({
						devicePubkey,
						linkId: requiredString(payload, "link_id"),
						action,
						success: payload.success !== false,
						error: typeof payload.error === "string" ? payload.error : undefined,
						event: payload.event,
					}),
				},
			}
		}
		case "phone.calendar.link": {
			if (!devicePubkey) return { ok: false, error: "device_identity_required" }
			const link = linkClaraEventToPhoneCalendar({
				devicePubkey,
				providerCalendarId: requiredString(payload, "provider_calendar_id"),
				eventId: requiredInt(payload, "event_id"),
			})
			return { ok: true, ref: { linkId: link.id, state: link.state } }
		}
		case "phone.calendar.promote": {
			if (!devicePubkey) return { ok: false, error: "device_identity_required" }
			const link = promotePhoneCalendarLink({ devicePubkey, linkId: requiredString(payload, "link_id") })
			return { ok: true, ref: { linkId: link.id, state: link.state } }
		}
		case "phone.calendar.demote": {
			if (!devicePubkey) return { ok: false, error: "device_identity_required" }
			const link = demotePhoneCalendarLink({
				devicePubkey,
				linkId: requiredString(payload, "link_id"),
			})
			return { ok: true, ref: { linkId: link.id, state: link.state, ownership: link.ownership } }
		}
		case "phone.calendar.detach": {
			if (!devicePubkey) return { ok: false, error: "device_identity_required" }
			const link = detachPhoneCalendarLink({
				devicePubkey,
				linkId: requiredString(payload, "link_id"),
			})
			return { ok: true, ref: { linkId: link.id, state: link.state } }
		}
		case "phone.calendar.move": {
			if (!devicePubkey) return { ok: false, error: "device_identity_required" }
			const link = movePhoneCalendarLink({
				devicePubkey,
				linkId: requiredString(payload, "link_id"),
				providerCalendarId: requiredString(payload, "provider_calendar_id"),
			})
			return { ok: true, ref: { linkId: link.id, state: link.state } }
		}
		case "phone.calendar.conflict.resolve": {
			if (!devicePubkey) return { ok: false, error: "device_identity_required" }
			const resolution = requiredString(payload, "resolution")
			if (resolution !== "android" && resolution !== "clara" && resolution !== "duplicate") {
				return { ok: false, error: "calendar_conflict_resolution_invalid" }
			}
			const resolved = resolvePhoneCalendarConflict({
				devicePubkey,
				linkId: requiredString(payload, "link_id"),
				resolution,
			})
			return {
				ok: true,
				ref: {
					linkId: resolved.link.id,
					state: resolved.link.state,
					duplicateEventId: resolved.duplicateEventId ?? null,
				},
			}
		}
		case "phone.contact.configure": {
			if (!devicePubkey) return { ok: false, error: "device_identity_required" }
			const preferences = configurePhoneContacts(payload, devicePubkey)
			return {
				ok: true,
				ref: {
					enabled: preferences.enabled,
					mode: preferences.collection_mode,
					fields: preferences.fields,
				},
			}
		}
		case "phone.contact.scan.begin": {
			if (!devicePubkey) return { ok: false, error: "device_identity_required" }
			return { ok: true, ref: beginPhoneContactScan(payload, devicePubkey) }
		}
		case "phone.contact.batch": {
			if (!devicePubkey) return { ok: false, error: "device_identity_required" }
			return { ok: true, ref: upsertPhoneContactBatch(payload, devicePubkey) }
		}
		case "phone.contact.changes": {
			if (!devicePubkey) return { ok: false, error: "device_identity_required" }
			return { ok: true, ref: applyPhoneContactChanges(payload, devicePubkey) }
		}
		case "phone.contact.scan.finish": {
			if (!devicePubkey) return { ok: false, error: "device_identity_required" }
			return { ok: true, ref: finishPhoneContactScan(payload, devicePubkey) }
		}
		case "phone.contact.purge": {
			if (!devicePubkey) return { ok: false, error: "device_identity_required" }
			if (payload.scope !== "all") return { ok: false, error: "contact_purge_scope_invalid" }
			return { ok: true, ref: purgePhoneContactsForDevice(devicePubkey) }
		}
		case "phone.context.configure": {
			if (!devicePubkey) return { ok: false, error: "device_identity_required" }
			return { ok: true, ref: { ...configurePhoneContext(payload, devicePubkey) } }
		}
		case "phone.context.observe": {
			if (!devicePubkey) return { ok: false, error: "device_identity_required" }
			return { ok: true, ref: upsertPhoneContextObservations(payload, devicePubkey) }
		}
		case "phone.context.place.upsert": {
			if (!devicePubkey) return { ok: false, error: "device_identity_required" }
			return { ok: true, ref: upsertPhonePlace(payload, devicePubkey) }
		}
		case "phone.context.place.remove": {
			if (!devicePubkey) return { ok: false, error: "device_identity_required" }
			return { ok: true, ref: { id: payload.id, removed: removePhonePlace(payload, devicePubkey) } }
		}
		case "phone.context.purge": {
			if (!devicePubkey) return { ok: false, error: "device_identity_required" }
			return { ok: true, ref: purgePhoneContext(payload, devicePubkey) }
		}
		case "phone.health.configure": {
			if (!devicePubkey) return { ok: false, error: "device_identity_required" }
			return { ok: true, ref: { ...configurePhoneHealth(payload, devicePubkey) } }
		}
		case "phone.health.batch": {
			if (!devicePubkey) return { ok: false, error: "device_identity_required" }
			return { ok: true, ref: upsertPhoneHealthBatch(payload, devicePubkey) }
		}
		case "phone.health.purge": {
			if (!devicePubkey) return { ok: false, error: "device_identity_required" }
			return { ok: true, ref: purgePhoneHealth(payload, devicePubkey) }
		}
		case "file.mkdir":
			return routeWrite(fileAction, userId, { body: { action: "mkdir", path: payload.path } })
		case "file.create":
			return routeWrite(fileAction, userId, {
				body: { action: "file", path: payload.path, content: payload.content },
			})
		case "file.write":
			return routeWrite(writeFile, userId, { body: payload })
		case "file.rename":
			return routeWrite(fileAction, userId, {
				body: { action: "rename", path: payload.path, nextPath: payload.nextPath },
			})
		case "file.delete":
			return routeWrite(fileAction, userId, { body: { action: "delete", path: payload.path } })
		case "memory.create":
			return routeWrite(createMemory, userId, { body: payload })
		case "memory.update":
			return routeWrite(updateMemory, userId, {
				params: { id: requiredString(payload, "id") },
				body: without(payload, "id"),
			})
		case "memory.delete":
			return routeWrite(deleteMemory, userId, { params: { id: requiredString(payload, "id") } })
		case "memory.reinforce":
			return routeWrite(reinforceMemory, userId, {
				params: { id: requiredString(payload, "id") },
				body: without(payload, "id"),
			})
		case "device.revoke":
			return deviceRevoke(userId, payload)
		case "device.revokeAll":
			return deviceRevokeAll(userId)
		case "chatEmbeddings.index":
			return routeWrite(indexEmbeddings, userId, { body: payload })
		default:
			return { ok: false, error: "unknown_op" }
	}
}

// ---------------------------------------------------------------------------
// Chat
// ---------------------------------------------------------------------------

function chatSend(payload: Record<string, unknown>): WriteResult {
	const content = str(payload.content)
	if (!content) return { ok: false, error: "content_required" }
	const temperature = optionalTemperature(payload.temperature)
	if (payload.temperature !== undefined && temperature === null) {
		return { ok: false, error: "temperature_out_of_range" }
	}
	const payloadAgent = optionalNullableString(payload.agentId)
	if (payload.agentId !== undefined && payloadAgent === undefined) {
		return { ok: false, error: "agent_id_invalid" }
	}
	const skillId = optionalString(payload.skillId)
	if (payload.skillId !== undefined && !skillId) return { ok: false, error: "skill_id_invalid" }

	cleanupRecentChatRuns()
	let sessionId = str(payload.sessionId)

	let session = sessionId ? getChatSession(sessionId) : null
	if (sessionId && !session) {
		return { ok: false, error: "session_not_found" }
	}
	if (sessionId && chatSessionIsLocked(sessionId)) return { ok: false, error: "session_locked" }
	if (sessionId && hasRunningChatRun(sessionId)) {
		return { ok: false, error: "run_in_progress", retryable: true }
	}

	if (!sessionId) {
		// No session: create a persistent one so the run is streamable and
		// synced (the app learns the id from this ack + the next sync).
		session = createChatSession(undefined)
		sessionId = session.id
	}
	if (!session) return { ok: false, error: "session_not_found" }

	// Persist the user turn — mirrors the web flow (the browser appends the
	// user message via POST /api/sessions/:id/messages, then POSTs /api/chat).
	// executeChatRun only persists assistant content; without this, pipe chat
	// transcripts are missing every user message.
	const userMessage = appendChatMessage(sessionId, "user", content)
	if (!userMessage) return { ok: false, error: "session_not_found" }

	// Capture history before createPersistentChatRun inserts the empty assistant
	// row that will receive this run's output. Feeding that placeholder back to
	// the model makes the dialogue end in an assistant turn; toWireMessages then
	// has to materialize it as "(performed a tool call)", which the model can
	// echo as the entire response.
	const messages = loadChatMessages(sessionId).map((message) => ({
		role: message.role === "assistant" ? ("assistant" as const) : ("user" as const),
		content: message.content,
	}))
	const { run, completion } = startPersistentChatRun({
		messages,
		sessionId,
		agentId: payloadAgent === null ? undefined : (payloadAgent ?? session.agent_id ?? undefined),
		skillId,
		temperature: temperature ?? undefined,
	})
	void completion
	return {
		ok: true,
		ref: {
			sessionId,
			runId: run.id,
			userMessageId: userMessage.id,
			assistantMessageId: run.assistantMessageId,
		},
	}
}

function optionalNullableString(value: unknown): string | null | undefined {
	if (value === undefined || value === null) return value
	return str(value) ?? undefined
}

function optionalTemperature(value: unknown): number | null | undefined {
	if (value === undefined) return undefined
	return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 2 ? value : null
}

function chatSteer(payload: Record<string, unknown>): WriteResult {
	const sessionId = str(payload.sessionId)
	if (!sessionId) return { ok: false, error: "session_id_required" }
	if (!getChatSession(sessionId)) return { ok: false, error: "session_not_found" }
	if (chatSessionIsLocked(sessionId)) return { ok: false, error: "session_locked" }

	const run = getSteerableChatRun(sessionId)
	if (!run) return { ok: false, error: "no_active_run" }

	const content = str(payload.content)
	if (!content) return { ok: false, error: "content_required" }
	const normalized = normalizeContent(content)
	if (displayText(normalized).trim().length === 0) return { ok: false, error: "content_empty" }

	const inserted = chatStore().appendMessage(sessionId, "user", normalized)
	if (!inserted) return { ok: false, error: "session_not_found" }
	const messageId = inserted.id
	enqueueSteer(run, { messageId, content: normalized })
	return {
		ok: true,
		ref: {
			messageId,
			sessionId,
			runId: run.id,
			userMessageId: messageId,
			assistantMessageId: run.assistantMessageId,
		},
	}
}

// ---------------------------------------------------------------------------
// Reactions / sessions
// ---------------------------------------------------------------------------

function messageReact(payload: Record<string, unknown>): WriteResult {
	const messageId = num(payload.messageId)
	const type = str(payload.type)
	if (messageId === null || !type) return { ok: false, error: "message_id_and_type_required" }
	const found = chatStore().findMessage(messageId)
	if (!found) return { ok: false, error: "message_not_found" }
	chatStore().updateMessage(found.chat.metadata.id, messageId, (message) => {
		message.reaction = type
	})
	return { ok: true, ref: { messageId } }
}

function sessionRename(payload: Record<string, unknown>): WriteResult {
	const sessionId = str(payload.sessionId)
	const name = str(payload.name)
	if (!sessionId || !name) return { ok: false, error: "session_id_and_name_required" }
	if (!getChatSession(sessionId)) return { ok: false, error: "session_not_found" }
	const updated = updateChatSession(sessionId, { name })
	return updated ? { ok: true, ref: { sessionId } } : { ok: false, error: "session_not_found" }
}

function sessionAgent(payload: Record<string, unknown>): WriteResult {
	const sessionId = str(payload.sessionId)
	if (!sessionId) return { ok: false, error: "session_id_required" }
	if (!getChatSession(sessionId)) return { ok: false, error: "session_not_found" }
	const agentId = payload.agentId === null ? null : str(payload.agentId)
	if (payload.agentId !== null && agentId === null) return { ok: false, error: "agent_id_required" }
	const updated = updateChatSession(sessionId, { agent_id: agentId })
	return updated ? { ok: true, ref: { sessionId, agentId } } : { ok: false, error: "session_not_found" }
}

function sessionArchive(payload: Record<string, unknown>): WriteResult {
	const sessionId = str(payload.sessionId)
	if (!sessionId) return { ok: false, error: "session_id_required" }
	if (!getChatSession(sessionId)) return { ok: false, error: "session_not_found" }
	const archived = payload.archived !== false
	updateChatSession(sessionId, { archived })
	return { ok: true, ref: { sessionId, archived } }
}

function sessionDelete(payload: Record<string, unknown>): WriteResult {
	const sessionId = str(payload.sessionId)
	if (!sessionId) return { ok: false, error: "session_id_required" }
	if (!getChatSession(sessionId)) return { ok: false, error: "session_not_found" }
	deleteChatSession(sessionId)
	return { ok: true, ref: { sessionId } }
}

// ---------------------------------------------------------------------------
// Todos
// ---------------------------------------------------------------------------

function todoCreate(payload: Record<string, unknown>, devicePubkey?: string): WriteResult {
	const title = str(payload.title)
	if (!title) return { ok: false, error: "title_required" }
	const priority =
		payload.priority === "low" || payload.priority === "high" || payload.priority === "urgent"
			? payload.priority
			: "normal"
	const item = getTodoHandle().createItem(
		{
			title,
			description: typeof payload.description === "string" ? payload.description : "",
			done: payload.done === true,
			priority,
			tags: Array.isArray(payload.tags) ? payload.tags.filter((t) => typeof t === "string") : undefined,
			dependencyIds: Array.isArray(payload.dependencyIds)
				? payload.dependencyIds.filter((id): id is number => typeof id === "number" && Number.isSafeInteger(id))
				: undefined,
			dueAt: jsonObj(payload.dueAt),
			metadata: jsonObj(payload.metadata) ?? undefined,
			sortOrder: typeof payload.sortOrder === "number" ? payload.sortOrder : undefined,
			archived: payload.archived === true,
			recurrence: jsonObj(payload.recurrence),
		},
		devicePubkey ? { devicePubkey } : undefined,
	)
	return { ok: true, ref: { id: item.id } }
}

function todoUpdate(payload: Record<string, unknown>, devicePubkey?: string): WriteResult {
	const id = num(payload.id)
	if (id === null) return { ok: false, error: "id_required" }
	const current = getTodoHandle().getItem(id)
	if (!current) return { ok: false, error: "todo_not_found" }
	const patch: Record<string, unknown> = {}
	if (payload.title !== undefined) patch.title = payload.title
	if (payload.description !== undefined) patch.description = payload.description
	if (payload.done !== undefined) patch.done = payload.done === true
	if (payload.priority !== undefined) patch.priority = payload.priority
	if (payload.tags !== undefined) patch.tags = payload.tags
	if (payload.dependencyIds !== undefined) patch.dependencyIds = payload.dependencyIds
	if (payload.dueAt !== undefined) patch.dueAt = payload.dueAt
	if (payload.metadata !== undefined) patch.metadata = payload.metadata
	if (payload.sortOrder !== undefined) patch.sortOrder = payload.sortOrder
	if (payload.archived !== undefined) patch.archived = payload.archived === true
	if (payload.recurrence !== undefined) patch.recurrence = payload.recurrence
	if (Object.keys(patch).length === 0) return { ok: false, error: "no_fields_to_update" }
	const conflict = entityPreconditionError(payload.ifMatch, patch, todoConflictValue(current), "todo")
	if (conflict) return { ok: false, error: conflict }
	// SAFETY: patch fields are validated against TodoItemPatch at the store boundary.
	const item = getTodoHandle().updateItem(id, patch, devicePubkey ? { devicePubkey } : undefined)
	if (!item) return { ok: false, error: "todo_not_found" }
	const next = item.done ? getTodoHandle().getSuccessor(item.id) : null
	return { ok: true, ref: { id: item.id, ...(next ? { nextId: next.id } : {}) } }
}

function todoDelete(payload: Record<string, unknown>, devicePubkey?: string): WriteResult {
	const id = num(payload.id)
	if (id === null) return { ok: false, error: "id_required" }
	const current = getTodoHandle().getItem(id)
	if (!current) return { ok: false, error: "todo_not_found" }
	const conflict = entityPreconditionError(
		payload.ifMatch,
		todoConflictValue(current),
		todoConflictValue(current),
		"todo",
	)
	if (conflict) return { ok: false, error: conflict }
	if (!getTodoHandle().deleteItem(id, devicePubkey ? { devicePubkey } : undefined)) {
		return { ok: false, error: "todo_not_found" }
	}
	return { ok: true, ref: { id } }
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

function eventCreate(payload: Record<string, unknown>, devicePubkey?: string): WriteResult {
	const title = str(payload.title)
	const at = payload.at
	if (!title || typeof at !== "object" || at === null) return { ok: false, error: "title_and_at_required" }
	const item = getEventHandle().createItem(
		{
			title,
			description: typeof payload.description === "string" ? payload.description : "",
			allDay: payload.allDay === true,
			metadata: jsonObj(payload.metadata) ?? undefined,
			at: at as never,
			duration: typeof payload.duration === "string" ? payload.duration : undefined,
			recurrence: payload.recurrence as never,
		},
		devicePubkey ? { calendarId: "clara", devicePubkey } : undefined,
	)
	return { ok: true, ref: { id: item.id } }
}

function eventUpdate(payload: Record<string, unknown>, devicePubkey?: string): WriteResult {
	const id = num(payload.id)
	if (id === null) return { ok: false, error: "id_required" }
	const current = getEventHandle().getItem(id)
	if (!current) return { ok: false, error: "event_not_found" }
	const patch: Record<string, unknown> = {}
	if (payload.title !== undefined) patch.title = payload.title
	if (payload.description !== undefined) patch.description = payload.description
	if (payload.allDay !== undefined) patch.allDay = payload.allDay
	if (payload.metadata !== undefined) patch.metadata = payload.metadata
	if (payload.at !== undefined) patch.at = payload.at
	if (payload.duration !== undefined) patch.duration = payload.duration
	if (payload.recurrence !== undefined) patch.recurrence = payload.recurrence
	if (Object.keys(patch).length === 0) return { ok: false, error: "no_fields_to_update" }
	const conflict = entityPreconditionError(payload.ifMatch, patch, eventConflictValue(current), "event")
	if (conflict) return { ok: false, error: conflict }
	// SAFETY: patch fields are validated against EventItemPatch at the store boundary.
	const item = getEventHandle().updateItem(
		id,
		patch,
		devicePubkey ? { calendarId: "clara", devicePubkey } : undefined,
	)
	if (!item) return { ok: false, error: "event_not_found" }
	return { ok: true, ref: { id: item.id } }
}

function eventDelete(payload: Record<string, unknown>, devicePubkey?: string): WriteResult {
	const id = num(payload.id)
	if (id === null) return { ok: false, error: "id_required" }
	const current = getEventHandle().getItem(id)
	if (!current) return { ok: false, error: "event_not_found" }
	const conflict = entityPreconditionError(
		payload.ifMatch,
		eventConflictValue(current),
		eventConflictValue(current),
		"event",
	)
	if (conflict) return { ok: false, error: conflict }
	if (!getEventHandle().deleteItem(id, devicePubkey ? { calendarId: "clara", devicePubkey } : undefined)) {
		return { ok: false, error: "event_not_found" }
	}
	return { ok: true, ref: { id } }
}

function entityPreconditionError(
	value: unknown,
	fields: Record<string, unknown>,
	current: Record<string, unknown>,
	entity: "todo" | "event",
): string | null {
	// Older paired apps did not send a precondition. Retain protocol
	// compatibility while current Android releases always provide one.
	if (value === undefined) return null
	if (!isObject(value)) return `${entity}_precondition_invalid`
	const required = Object.keys(fields).sort()
	const supplied = Object.keys(value).sort()
	if (!isDeepStrictEqual(supplied, required)) return `${entity}_precondition_invalid`
	for (const field of required) {
		if (!isDeepStrictEqual(value[field], current[field])) return `${entity}_conflict`
	}
	return null
}

function todoConflictValue(item: ReturnType<ReturnType<typeof getTodoHandle>["getItem"]>): Record<string, unknown> {
	if (!item) return {}
	return {
		title: item.title,
		description: item.description,
		done: item.done,
		priority: item.priority,
		tags: item.tags,
		dependencyIds: item.dependencyIds,
		dueAt: item.dueAt,
		metadata: item.metadata,
		sortOrder: item.sortOrder,
		archived: item.archivedAt !== null,
		recurrence: item.recurrence,
	}
}

function eventConflictValue(item: ReturnType<ReturnType<typeof getEventHandle>["getItem"]>): Record<string, unknown> {
	if (!item) return {}
	return {
		title: item.title,
		description: item.description,
		allDay: item.allDay,
		metadata: item.metadata,
		at: item.at,
		duration: item.duration,
		recurrence: item.recurrence,
	}
}

// ---------------------------------------------------------------------------
// Settings / device registry
// ---------------------------------------------------------------------------

async function settingsUpdate(userId: string, payload: Record<string, unknown>): Promise<WriteResult> {
	const scope = str(payload.scope)
	const patch = jsonObj(payload.patch)
	if (!patch) return { ok: false, error: "settings_patch_required" }
	const current = await loadSettings()
	if (scope === "device") {
		if (patch.mcpServers !== undefined) return { ok: false, error: "use_settings_mcp_mutation" }
		const withMcp = payload.mcp === undefined ? current : applyMobileMcpMutation(current, payload.mcp)
		const merged = deepMerge(withMcp as unknown as Record<string, unknown>, patch)
		return routeWrite(saveDeviceSettings, userId, { body: merged })
	}
	if (scope === "user") {
		const base = {
			contextSize: current.contextSize,
			workspace: current.workspace,
			memoryContext: current.memoryContext,
		}
		return routeWrite(saveUserPreferences, userId, { body: deepMerge(base, patch) })
	}
	return { ok: false, error: "settings_scope_required" }
}

function deviceRevoke(userId: string, payload: Record<string, unknown>): WriteResult {
	const id = requiredInt(payload, "id")
	const store = getAppHandle()
	const device = store.getDevice(id)
	if (device?.user !== userId) return { ok: false, error: "device_not_found" }
	prepareAutomationDeviceRevoke(getAutomationStore(), device.pubkey)
	if (!store.revokeDevice(id)) return { ok: false, error: "device_revoke_failed" }
	const cancelledCommands = cancelPhoneDeviceCommandsForDevice(device.pubkey, `device_revoke:${userId}`)
	purgePhoneNotificationsForDevice(device.pubkey)
	purgePhoneCalendarData({ scope: "all" }, device.pubkey)
	purgePhoneContactsForDevice(device.pubkey)
	purgePhoneContextForDevice(device.pubkey)
	purgePhoneHealthForDevice(device.pubkey)
	finishAutomationDeviceRevoke(getAutomationStore(), device.pubkey)
	return { ok: true, ref: { id, cancelledCommands } }
}

function deviceRevokeAll(userId: string): WriteResult {
	const store = getAppHandle()
	let revoked = 0
	for (const device of store.listDevices()) {
		if (device.user === userId && !device.revoked) {
			prepareAutomationDeviceRevoke(getAutomationStore(), device.pubkey)
			if (!store.revokeDevice(device.id)) continue
			cancelPhoneDeviceCommandsForDevice(device.pubkey, `device_revoke:${userId}`)
			purgePhoneNotificationsForDevice(device.pubkey)
			purgePhoneCalendarData({ scope: "all" }, device.pubkey)
			purgePhoneContactsForDevice(device.pubkey)
			purgePhoneContextForDevice(device.pubkey)
			purgePhoneHealthForDevice(device.pubkey)
			finishAutomationDeviceRevoke(getAutomationStore(), device.pubkey)
			revoked += 1
		}
	}
	return { ok: true, ref: { revoked } }
}
