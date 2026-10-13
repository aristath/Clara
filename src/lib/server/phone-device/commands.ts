import { randomUUID } from "node:crypto"
import type { Database as DatabaseType } from "better-sqlite3"
import { getUserStateHandle } from "$lib/server/core/user-db"
import { normalizePhoneHealthWrite, type PhoneHealthWriteRequest } from "$lib/server/phone-health/write"

export type PhoneDeviceCommandKind =
	| "message_compose"
	| "call_prepare"
	| "call_place"
	| "contact_create"
	| "contact_edit"
	| "contact_delete"
	| "location_current"
	| "navigation_prepare"
	| "alarm_set"
	| "timer_start"
	| "flashlight_set"
	| "volume_adjust"
	| "media_control"
	| "dnd_set"
	| "app_open"
	| "settings_open"
	| "link_open"
	| "email_compose"
	| "contact_open"
	| "document_open"
	| "clipboard_read"
	| "clipboard_write"
	| "health_write"
	| "accessibility_workflow"
export type PhoneDeviceCommandStatus =
	| "pending_confirmation"
	| "pending_execution"
	| "executed"
	| "denied"
	| "expired"
	| "failed"
	| "cancelled"

export interface PhoneContactLabeledValue {
	value: string
	label?: string
}

export interface PhoneContactRelationship {
	name: string
	label?: string
}

export interface PhoneContactDraft {
	displayName?: string | null
	phones?: PhoneContactLabeledValue[]
	emails?: PhoneContactLabeledValue[]
	organization?: string | null
	jobTitle?: string | null
	notes?: string | null
	birthday?: string | null
	relationships?: PhoneContactRelationship[]
}

export interface PhoneAccessibilitySelector {
	viewId?: string
	text?: string
	contentDescription?: string
	className?: string
}

export type PhoneAccessibilityStep =
	| { id: string; action: "launch"; packageName: string }
	| {
			id: string
			action: "click" | "long_click"
			packageName: string
			selector: PhoneAccessibilitySelector
			risk?: "ordinary" | "sensitive"
	  }
	| {
			id: string
			action: "set_text"
			packageName: string
			selector: PhoneAccessibilitySelector
			text: string
			risk?: "ordinary" | "sensitive"
	  }
	| {
			id: string
			action: "scroll"
			packageName: string
			selector?: PhoneAccessibilitySelector
			direction: "up" | "down" | "left" | "right" | "forward" | "backward"
	  }
	| {
			id: string
			action: "gesture"
			packageName: string
			selector: PhoneAccessibilitySelector
			gesture: "tap" | "swipe_up" | "swipe_down" | "swipe_left" | "swipe_right"
			durationMs?: number
			risk?: "ordinary" | "sensitive"
	  }
	| {
			id: string
			action: "global_action"
			packageName: string
			globalAction: "back" | "home" | "recents" | "notifications" | "quick_settings"
	  }
	| {
			id: string
			action: "wait"
			packageName: string
			selector: PhoneAccessibilitySelector
			timeoutMs?: number
	  }

export type PhoneDeviceCommandRequest =
	| { kind: "message_compose"; recipient?: string; body?: string }
	| { kind: "call_prepare"; phoneNumber: string }
	| { kind: "call_place"; phoneNumber: string }
	| { kind: "contact_create"; draft: PhoneContactDraft }
	| { kind: "contact_edit"; contactId: string; expectedProviderFingerprint: string; draft: PhoneContactDraft }
	| { kind: "contact_delete"; contactId: string; expectedProviderFingerprint: string }
	| { kind: "location_current"; precision: "approximate" | "precise" }
	| {
			kind: "navigation_prepare"
			query?: string
			latitude?: number
			longitude?: number
			label?: string
			mode: "show" | "navigate"
	  }
	| {
			kind: "alarm_set"
			hour: number
			minutes: number
			message?: string
			days?: number[]
	  }
	| { kind: "timer_start"; seconds: number; message?: string }
	| { kind: "flashlight_set"; enabled: boolean }
	| {
			kind: "volume_adjust"
			stream: "media" | "ring" | "notification" | "alarm"
			action: "set" | "raise" | "lower" | "mute" | "unmute"
			levelPercent?: number
	  }
	| {
			kind: "media_control"
			action: "play" | "pause" | "toggle" | "next" | "previous" | "stop"
			packageName?: string
	  }
	| { kind: "dnd_set"; mode: "off" | "priority" | "alarms_only" | "total_silence" }
	| { kind: "app_open"; packageName: string }
	| {
			kind: "settings_open"
			page:
				| "general"
				| "wifi"
				| "bluetooth"
				| "location"
				| "display"
				| "sound"
				| "notifications"
				| "battery_saver"
				| "privacy"
				| "accessibility"
				| "default_apps"
				| "app_details"
				| "app_notifications"
			packageName?: string
	  }
	| { kind: "link_open"; url: string }
	| {
			kind: "email_compose"
			to?: string[]
			cc?: string[]
			bcc?: string[]
			subject?: string
			body?: string
	  }
	| { kind: "contact_open"; contactId: string }
	| {
			kind: "document_open"
			source: "workspace"
			path: string
			expectedSha256?: string
	  }
	| {
			kind: "document_open"
			source: "asset"
			assetId: string
			expectedSha256?: string
	  }
	| { kind: "clipboard_read" }
	| { kind: "clipboard_write"; text: string; sensitive?: boolean }
	| { kind: "health_write"; record: PhoneHealthWriteRequest }
	| {
			kind: "accessibility_workflow"
			userRequest: string
			allowedPackages: string[]
			steps: PhoneAccessibilityStep[]
			risk?: "ordinary" | "sensitive"
	  }

export interface PhoneDeviceCommand {
	id: string
	device_pubkey: string
	kind: PhoneDeviceCommandKind
	payload_json: string
	status: PhoneDeviceCommandStatus
	requested_by: string
	confirmation_policy: "always" | "biometric" | "preauthorized"
	completed_by: string | null
	automation_run_id: string | null
	first_offered_at: number | null
	last_offered_at: number | null
	acknowledged_at: number | null
	delivery_attempts: number
	created_at: number
	expires_at: number
	completed_at: number | null
	result_json: string | null
}

export interface PhoneDeviceCommandAudit {
	id: number
	command_id: string
	device_pubkey: string
	event: "queued" | "offered" | "acknowledged" | "executed" | "denied" | "expired" | "failed" | "cancelled"
	actor: string
	occurred_at: number
	detail_json: string
}

export interface PhoneDeviceCommandQueueOptions {
	automationRunId?: string
	/** The user-approved automation authority satisfies ordinary local review. */
	automationAuthorized?: boolean
}

export interface NormalizedPhoneDeviceCommand {
	kind: PhoneDeviceCommandKind
	payload: Record<string, unknown>
}

const COMMAND_TTL_MS = 60 * 60_000
const MAX_DEVICE_KEY = 1_024
const MAX_PHONE = 128
const MAX_EMAIL = 320
const MAX_CONTACT_NAME = 500
const MAX_CONTACT_LABEL = 100
const MAX_CONTACT_VALUES = 20
const MAX_CONTACT_NOTES = 200_000
const MAX_MESSAGE_BODY = 4_000
const MAX_RESULT_MESSAGE = 1_000
const MAX_HEALTH_RECORD_ID = 256
const MAX_REQUESTED_BY = 200
const MAX_NAVIGATION_QUERY = 500
const MAX_CLOCK_MESSAGE = 200
const MAX_URL = 2_048
const MAX_EMAIL_RECIPIENTS = 20
const MAX_EMAIL_SUBJECT = 500
const MAX_EMAIL_BODY = 10_000
const MAX_CLIPBOARD_TEXT = 32_768
const MAX_DOCUMENT_PATH = 4_096
const MAX_DOCUMENT_ASSET_ID = 256
const MAX_ACCESSIBILITY_REQUEST = 1_000
const MAX_ACCESSIBILITY_PACKAGES = 8
const MAX_ACCESSIBILITY_STEPS = 32
const MAX_ACCESSIBILITY_STEP_ID = 64
const MAX_ACCESSIBILITY_SELECTOR = 500
const MAX_ACCESSIBILITY_TEXT = 4_000
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const PHONE = /^[0-9+*#(). \t-]+$/
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const CONTACT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const ANDROID_PACKAGE = /^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z0-9_]+)+$/
const ACCESSIBILITY_STEP_ID = /^[A-Za-z0-9_-]+$/
const ANDROID_VIEW_ID = /^([A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z0-9_]+)+):id\/[A-Za-z0-9_]+$/
const DOCUMENT_ASSET_ID = /^[A-Za-z0-9_-]+$/
const SHA256 = /^[0-9a-f]{64}$/
const SETTINGS_PAGES = new Set([
	"general",
	"wifi",
	"bluetooth",
	"location",
	"display",
	"sound",
	"notifications",
	"battery_saver",
	"privacy",
	"accessibility",
	"default_apps",
	"app_details",
	"app_notifications",
])

function trimmedOptional(value: string | null | undefined): string | null {
	const trimmed = value?.trim() ?? ""
	return trimmed || null
}

function phone(value: string | undefined, error: string): string {
	const trimmed = trimmedOptional(value)
	if (!trimmed || trimmed.length > MAX_PHONE || !PHONE.test(trimmed) || !/[0-9]/.test(trimmed)) {
		throw new Error(error)
	}
	return trimmed
}

function hasInvalidControl(value: string, multiline: boolean): boolean {
	for (const character of value) {
		const code = character.charCodeAt(0)
		if (code === 0x7f) return true
		if (code <= 0x1f && (!multiline || (code !== 0x09 && code !== 0x0a && code !== 0x0d))) return true
	}
	return false
}

function bounded(value: string | null | undefined, max: number, error: string, multiline = false): string | null {
	const trimmed = trimmedOptional(value)
	if (!trimmed) return null
	if (trimmed.length > max || hasInvalidControl(trimmed, multiline)) throw new Error(error)
	return trimmed
}

function labeledValues(
	values: PhoneContactLabeledValue[] | undefined,
	kind: "phone" | "email",
): Record<string, string>[] {
	if (values === undefined) return []
	if (!Array.isArray(values) || values.length > MAX_CONTACT_VALUES) throw new Error(`contact_${kind}s_invalid`)
	return values.map((item) => {
		if (!item || typeof item !== "object") throw new Error(`contact_${kind}_invalid`)
		const raw = bounded(item.value, kind === "phone" ? MAX_PHONE : MAX_EMAIL, `contact_${kind}_invalid`)
		if (!raw) throw new Error(`contact_${kind}_invalid`)
		const value = kind === "phone" ? phone(raw, "contact_phone_invalid") : raw
		if (kind === "email" && !EMAIL.test(value)) throw new Error("contact_email_invalid")
		const label = bounded(item.label, MAX_CONTACT_LABEL, `contact_${kind}_label_invalid`)
		return { value, ...(label ? { label } : {}) }
	})
}

function relationships(values: PhoneContactRelationship[] | undefined): Record<string, string>[] {
	if (values === undefined) return []
	if (!Array.isArray(values) || values.length > MAX_CONTACT_VALUES) throw new Error("contact_relationships_invalid")
	return values.map((item) => {
		if (!item || typeof item !== "object") throw new Error("contact_relationship_invalid")
		const name = bounded(item.name, MAX_CONTACT_NAME, "contact_relationship_invalid")
		if (!name) throw new Error("contact_relationship_invalid")
		const label = bounded(item.label, MAX_CONTACT_LABEL, "contact_relationship_label_invalid")
		return { name, ...(label ? { label } : {}) }
	})
}

function birthday(value: string | undefined): string | null {
	const normalized = bounded(value, 10, "contact_birthday_invalid")
	if (!normalized) return null
	const match = /^(?:(\d{4})-(\d{2})-(\d{2})|--(\d{2})-(\d{2}))$/.exec(normalized)
	if (!match) throw new Error("contact_birthday_invalid")
	const year = match[1] ? Number(match[1]) : 2000
	const month = Number(match[2] ?? match[4])
	const day = Number(match[3] ?? match[5])
	const parsed = new Date(Date.UTC(year, month - 1, day))
	if (parsed.getUTCFullYear() !== year || parsed.getUTCMonth() !== month - 1 || parsed.getUTCDate() !== day) {
		throw new Error("contact_birthday_invalid")
	}
	return normalized
}

function androidPackage(value: string | undefined, error: string): string {
	const normalized = bounded(value, 255, error)
	if (!normalized || !ANDROID_PACKAGE.test(normalized)) throw new Error(error)
	return normalized
}

function emailRecipients(values: string[] | undefined, field: string): string[] {
	if (values === undefined) return []
	if (!Array.isArray(values) || values.length > MAX_EMAIL_RECIPIENTS) throw new Error(`${field}_invalid`)
	const normalized = values.map((value) => {
		const recipient = bounded(value, MAX_EMAIL, `${field}_invalid`)
		if (!recipient || !EMAIL.test(recipient)) throw new Error(`${field}_invalid`)
		return recipient
	})
	if (new Set(normalized.map((recipient) => recipient.toLowerCase())).size !== normalized.length) {
		throw new Error(`${field}_duplicate`)
	}
	return normalized
}

function webUrl(value: string): string {
	const normalized = bounded(value, MAX_URL, "link_url_invalid")
	if (!normalized) throw new Error("link_url_invalid")
	let parsed: URL
	try {
		parsed = new URL(normalized)
	} catch {
		throw new Error("link_url_invalid")
	}
	if ((parsed.protocol !== "https:" && parsed.protocol !== "http:") || !parsed.hostname) {
		throw new Error("link_url_invalid")
	}
	if (parsed.username || parsed.password) throw new Error("link_url_credentials_forbidden")
	return parsed.href
}

function contactDraft(draft: PhoneContactDraft, allowEmptyCollections = false): Record<string, unknown> {
	if (!draft || typeof draft !== "object" || Array.isArray(draft)) throw new Error("contact_draft_invalid")
	const scalar = (value: string | null | undefined, max: number, error: string, multiline = false) => {
		if (value === undefined || value === null) return value
		const normalized = bounded(value, max, error, multiline)
		if (normalized === null) throw new Error(error)
		return normalized
	}
	const displayName = scalar(draft.displayName, MAX_CONTACT_NAME, "contact_display_name_invalid")
	const phones = draft.phones === undefined ? undefined : labeledValues(draft.phones, "phone")
	const emails = draft.emails === undefined ? undefined : labeledValues(draft.emails, "email")
	const organization = scalar(draft.organization, MAX_CONTACT_NAME, "contact_organization_invalid")
	const jobTitle = scalar(draft.jobTitle, MAX_CONTACT_NAME, "contact_job_title_invalid")
	const notes = (() => {
		if (draft.notes === undefined || draft.notes === null) return draft.notes
		if (!draft.notes.trim() || draft.notes.length > MAX_CONTACT_NOTES || hasInvalidControl(draft.notes, true)) {
			throw new Error("contact_notes_invalid")
		}
		return draft.notes
	})()
	const birthdayValue =
		draft.birthday === undefined || draft.birthday === null ? draft.birthday : birthday(draft.birthday)
	const relationshipValues = draft.relationships === undefined ? undefined : relationships(draft.relationships)
	const result = {
		...(displayName !== undefined ? { display_name: displayName } : {}),
		...(phones !== undefined ? { phones } : {}),
		...(emails !== undefined ? { emails } : {}),
		...(organization !== undefined ? { organization } : {}),
		...(jobTitle !== undefined ? { job_title: jobTitle } : {}),
		...(notes !== undefined ? { notes } : {}),
		...(birthdayValue !== undefined ? { birthday: birthdayValue } : {}),
		...(relationshipValues !== undefined ? { relationships: relationshipValues } : {}),
	}
	if (
		Object.keys(result).length === 0 ||
		(!allowEmptyCollections &&
			Object.values(result).every((value) => value === null || (Array.isArray(value) && value.length === 0)))
	) {
		throw new Error("contact_content_required")
	}
	return result
}

function accessibilityPackage(value: string, error: string): string {
	const normalized = bounded(value, 255, error)
	if (!normalized || !ANDROID_PACKAGE.test(normalized) || normalized === "clara.app") throw new Error(error)
	return normalized
}

function accessibilitySelector(
	selector: PhoneAccessibilitySelector | undefined,
	packageName: string,
	required: boolean,
): Record<string, string> | undefined {
	if (selector === undefined) {
		if (required) throw new Error("accessibility_selector_required")
		return undefined
	}
	if (!selector || typeof selector !== "object" || Array.isArray(selector)) {
		throw new Error("accessibility_selector_invalid")
	}
	const viewId = bounded(selector.viewId, MAX_ACCESSIBILITY_SELECTOR, "accessibility_selector_invalid")
	const text = bounded(selector.text, MAX_ACCESSIBILITY_SELECTOR, "accessibility_selector_invalid", true)
	const contentDescription = bounded(
		selector.contentDescription,
		MAX_ACCESSIBILITY_SELECTOR,
		"accessibility_selector_invalid",
		true,
	)
	const className = bounded(selector.className, MAX_ACCESSIBILITY_SELECTOR, "accessibility_selector_invalid")
	if (!viewId && !text && !contentDescription) throw new Error("accessibility_selector_identity_required")
	if (viewId) {
		const match = ANDROID_VIEW_ID.exec(viewId)
		if (match?.[1] !== packageName) throw new Error("accessibility_view_id_invalid")
	}
	return {
		...(viewId ? { view_id: viewId } : {}),
		...(text ? { text } : {}),
		...(contentDescription ? { content_description: contentDescription } : {}),
		...(className ? { class_name: className } : {}),
	}
}

function accessibilityWorkflow(
	request: Extract<PhoneDeviceCommandRequest, { kind: "accessibility_workflow" }>,
): Record<string, unknown> {
	const userRequest = bounded(request.userRequest, MAX_ACCESSIBILITY_REQUEST, "accessibility_request_invalid", true)
	if (!userRequest) throw new Error("accessibility_request_invalid")
	if (
		!Array.isArray(request.allowedPackages) ||
		request.allowedPackages.length === 0 ||
		request.allowedPackages.length > MAX_ACCESSIBILITY_PACKAGES
	) {
		throw new Error("accessibility_packages_invalid")
	}
	const allowedPackages = request.allowedPackages.map((value) =>
		accessibilityPackage(value, "accessibility_package_invalid"),
	)
	if (new Set(allowedPackages).size !== allowedPackages.length) throw new Error("accessibility_packages_duplicate")
	const allowed = new Set(allowedPackages)
	if (!Array.isArray(request.steps) || request.steps.length === 0 || request.steps.length > MAX_ACCESSIBILITY_STEPS) {
		throw new Error("accessibility_steps_invalid")
	}
	const stepIds = new Set<string>()
	let sensitive = request.risk === "sensitive"
	if (request.risk !== undefined && request.risk !== "ordinary" && request.risk !== "sensitive") {
		throw new Error("accessibility_risk_invalid")
	}
	const steps = request.steps.map((step) => {
		if (!step || typeof step !== "object" || Array.isArray(step)) throw new Error("accessibility_step_invalid")
		const id = bounded(step.id, MAX_ACCESSIBILITY_STEP_ID, "accessibility_step_id_invalid")
		if (!id || !ACCESSIBILITY_STEP_ID.test(id)) throw new Error("accessibility_step_id_invalid")
		if (stepIds.has(id)) throw new Error("accessibility_step_id_duplicate")
		stepIds.add(id)
		const packageName = accessibilityPackage(step.packageName, "accessibility_step_package_invalid")
		if (!allowed.has(packageName)) throw new Error("accessibility_step_package_not_allowed")
		if (step.action === "launch") return { id, action: step.action, package_name: packageName }
		if (step.action === "click" || step.action === "long_click") {
			if (step.risk !== undefined && step.risk !== "ordinary" && step.risk !== "sensitive") {
				throw new Error("accessibility_risk_invalid")
			}
			if (step.risk === "sensitive") sensitive = true
			return {
				id,
				action: step.action,
				package_name: packageName,
				selector: accessibilitySelector(step.selector, packageName, true),
				...(step.risk ? { risk: step.risk } : {}),
			}
		}
		if (step.action === "set_text") {
			if (step.risk !== undefined && step.risk !== "ordinary" && step.risk !== "sensitive") {
				throw new Error("accessibility_risk_invalid")
			}
			if (step.risk === "sensitive") sensitive = true
			const text = bounded(step.text, MAX_ACCESSIBILITY_TEXT, "accessibility_text_invalid", true)
			if (!text) throw new Error("accessibility_text_invalid")
			return {
				id,
				action: step.action,
				package_name: packageName,
				selector: accessibilitySelector(step.selector, packageName, true),
				text,
				...(step.risk ? { risk: step.risk } : {}),
			}
		}
		if (step.action === "scroll") {
			if (!["up", "down", "left", "right", "forward", "backward"].includes(step.direction)) {
				throw new Error("accessibility_scroll_direction_invalid")
			}
			return {
				id,
				action: step.action,
				package_name: packageName,
				...(step.selector ? { selector: accessibilitySelector(step.selector, packageName, false) } : {}),
				direction: step.direction,
			}
		}
		if (step.action === "gesture") {
			if (!["tap", "swipe_up", "swipe_down", "swipe_left", "swipe_right"].includes(step.gesture)) {
				throw new Error("accessibility_gesture_invalid")
			}
			const durationMs = step.durationMs ?? 300
			if (!Number.isSafeInteger(durationMs) || durationMs < 100 || durationMs > 1_000) {
				throw new Error("accessibility_gesture_duration_invalid")
			}
			if (step.risk !== undefined && step.risk !== "ordinary" && step.risk !== "sensitive") {
				throw new Error("accessibility_risk_invalid")
			}
			if (step.risk === "sensitive") sensitive = true
			return {
				id,
				action: step.action,
				package_name: packageName,
				selector: accessibilitySelector(step.selector, packageName, true),
				gesture: step.gesture,
				duration_ms: durationMs,
				...(step.risk ? { risk: step.risk } : {}),
			}
		}
		if (step.action === "global_action") {
			if (!["back", "home", "recents", "notifications", "quick_settings"].includes(step.globalAction)) {
				throw new Error("accessibility_global_action_invalid")
			}
			return { id, action: step.action, package_name: packageName, global_action: step.globalAction }
		}
		if (step.action === "wait") {
			const timeoutMs = step.timeoutMs ?? 5_000
			if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 250 || timeoutMs > 10_000) {
				throw new Error("accessibility_wait_timeout_invalid")
			}
			return {
				id,
				action: step.action,
				package_name: packageName,
				selector: accessibilitySelector(step.selector, packageName, true),
				timeout_ms: timeoutMs,
			}
		}
		throw new Error("accessibility_action_invalid")
	})
	return {
		user_request: userRequest,
		allowed_packages: allowedPackages,
		risk: sensitive ? "sensitive" : "ordinary",
		steps,
	}
}

function normalizedPayload(request: PhoneDeviceCommandRequest, now: number): Record<string, unknown> {
	if (request.kind === "message_compose") {
		const recipient = trimmedOptional(request.recipient)
		const body = trimmedOptional(request.body)
		if (!recipient && !body) throw new Error("message_content_required")
		if (recipient) phone(recipient, "message_recipient_invalid")
		if (body && body.length > MAX_MESSAGE_BODY) throw new Error("message_body_too_large")
		return { recipient, body }
	}
	if (request.kind === "call_prepare" || request.kind === "call_place") {
		return { phone_number: phone(request.phoneNumber, "phone_number_invalid") }
	}
	if (request.kind === "contact_create") return contactDraft(request.draft)
	if (request.kind === "contact_edit" || request.kind === "contact_delete") {
		const contactId = request.contactId.trim().toLowerCase()
		if (!CONTACT_ID.test(contactId)) throw new Error("phone_contact_id_invalid")
		const expectedProviderFingerprint = request.expectedProviderFingerprint.trim().toLowerCase()
		if (!SHA256.test(expectedProviderFingerprint)) throw new Error("phone_contact_fingerprint_invalid")
		return request.kind === "contact_delete"
			? { contact_id: contactId, expected_provider_fingerprint: expectedProviderFingerprint }
			: {
					contact_id: contactId,
					expected_provider_fingerprint: expectedProviderFingerprint,
					...contactDraft(request.draft, true),
				}
	}
	if (request.kind === "location_current") {
		if (request.precision !== "approximate" && request.precision !== "precise") {
			throw new Error("location_precision_invalid")
		}
		return { precision: request.precision }
	}
	if (request.kind === "navigation_prepare") {
		if (request.mode !== "show" && request.mode !== "navigate") throw new Error("navigation_mode_invalid")
		const query = bounded(request.query, MAX_NAVIGATION_QUERY, "navigation_query_invalid")
		if (query && (/^[a-z][a-z0-9+.-]*:/i.test(query) || query.includes("://"))) {
			throw new Error("navigation_query_invalid")
		}
		const latitude = request.latitude
		const longitude = request.longitude
		if ((latitude === undefined) !== (longitude === undefined)) throw new Error("navigation_location_invalid")
		if (latitude !== undefined && (!Number.isFinite(latitude) || latitude < -90 || latitude > 90)) {
			throw new Error("navigation_location_invalid")
		}
		if (longitude !== undefined && (!Number.isFinite(longitude) || longitude < -180 || longitude > 180)) {
			throw new Error("navigation_location_invalid")
		}
		if (!query && latitude === undefined) throw new Error("navigation_destination_required")
		const label = bounded(request.label, MAX_CONTACT_NAME, "navigation_label_invalid")
		return {
			mode: request.mode,
			...(query ? { query } : {}),
			...(latitude !== undefined ? { latitude, longitude } : {}),
			...(label ? { label } : {}),
		}
	}
	if (request.kind === "alarm_set") {
		if (!Number.isSafeInteger(request.hour) || request.hour < 0 || request.hour > 23) {
			throw new Error("alarm_hour_invalid")
		}
		if (!Number.isSafeInteger(request.minutes) || request.minutes < 0 || request.minutes > 59) {
			throw new Error("alarm_minutes_invalid")
		}
		const message = bounded(request.message, MAX_CLOCK_MESSAGE, "alarm_message_invalid")
		const days = request.days ?? []
		if (
			!Array.isArray(days) ||
			days.length > 7 ||
			days.some((day) => !Number.isSafeInteger(day) || day < 1 || day > 7)
		) {
			throw new Error("alarm_days_invalid")
		}
		if (new Set(days).size !== days.length) throw new Error("alarm_days_duplicate")
		return {
			hour: request.hour,
			minutes: request.minutes,
			...(message ? { message } : {}),
			...(days.length > 0 ? { days: [...days].sort((left, right) => left - right) } : {}),
		}
	}
	if (request.kind === "timer_start") {
		if (!Number.isSafeInteger(request.seconds) || request.seconds < 1 || request.seconds > 86_400) {
			throw new Error("timer_seconds_invalid")
		}
		const message = bounded(request.message, MAX_CLOCK_MESSAGE, "timer_message_invalid")
		return { seconds: request.seconds, ...(message ? { message } : {}) }
	}
	if (request.kind === "flashlight_set") {
		if (typeof request.enabled !== "boolean") throw new Error("flashlight_state_invalid")
		return { enabled: request.enabled }
	}
	if (request.kind === "volume_adjust") {
		if (!["media", "ring", "notification", "alarm"].includes(request.stream)) {
			throw new Error("volume_stream_invalid")
		}
		if (!["set", "raise", "lower", "mute", "unmute"].includes(request.action)) {
			throw new Error("volume_action_invalid")
		}
		if (request.action === "set") {
			if (
				!Number.isSafeInteger(request.levelPercent) ||
				request.levelPercent === undefined ||
				request.levelPercent < 0 ||
				request.levelPercent > 100
			) {
				throw new Error("volume_level_invalid")
			}
			return { stream: request.stream, action: request.action, level_percent: request.levelPercent }
		}
		if (request.levelPercent !== undefined) throw new Error("volume_level_unexpected")
		return { stream: request.stream, action: request.action }
	}
	if (request.kind === "media_control") {
		if (!["play", "pause", "toggle", "next", "previous", "stop"].includes(request.action)) {
			throw new Error("media_action_invalid")
		}
		const packageName = bounded(request.packageName, 255, "media_package_invalid")
		if (packageName && !ANDROID_PACKAGE.test(packageName)) throw new Error("media_package_invalid")
		return { action: request.action, ...(packageName ? { package_name: packageName } : {}) }
	}
	if (request.kind === "dnd_set") {
		if (!["off", "priority", "alarms_only", "total_silence"].includes(request.mode)) {
			throw new Error("dnd_mode_invalid")
		}
		return { mode: request.mode }
	}
	if (request.kind === "app_open") {
		return { package_name: androidPackage(request.packageName, "app_package_invalid") }
	}
	if (request.kind === "settings_open") {
		if (!SETTINGS_PAGES.has(request.page)) throw new Error("settings_page_invalid")
		const requiresPackage = request.page === "app_details" || request.page === "app_notifications"
		if (requiresPackage) {
			return {
				page: request.page,
				package_name: androidPackage(request.packageName, "settings_package_required"),
			}
		}
		if (request.packageName !== undefined) throw new Error("settings_package_unexpected")
		return { page: request.page }
	}
	if (request.kind === "link_open") return { url: webUrl(request.url) }
	if (request.kind === "email_compose") {
		const to = emailRecipients(request.to, "email_to")
		const cc = emailRecipients(request.cc, "email_cc")
		const bcc = emailRecipients(request.bcc, "email_bcc")
		const subject = bounded(request.subject, MAX_EMAIL_SUBJECT, "email_subject_invalid", true)
		const body = bounded(request.body, MAX_EMAIL_BODY, "email_body_invalid", true)
		if (to.length + cc.length + bcc.length === 0 && !subject && !body) throw new Error("email_content_required")
		return {
			...(to.length > 0 ? { to } : {}),
			...(cc.length > 0 ? { cc } : {}),
			...(bcc.length > 0 ? { bcc } : {}),
			...(subject ? { subject } : {}),
			...(body ? { body } : {}),
		}
	}
	if (request.kind === "contact_open") {
		const contactId = request.contactId.trim().toLowerCase()
		if (!CONTACT_ID.test(contactId)) throw new Error("phone_contact_id_invalid")
		return { contact_id: contactId }
	}
	if (request.kind === "document_open") {
		const expectedSha256 = request.expectedSha256?.trim().toLowerCase()
		if (expectedSha256 !== undefined && !SHA256.test(expectedSha256)) {
			throw new Error("document_sha256_invalid")
		}
		if (request.source === "workspace") {
			const path = request.path.trim()
			if (
				!path ||
				path.length > MAX_DOCUMENT_PATH ||
				path.startsWith("/") ||
				path.includes("\\") ||
				hasInvalidControl(path, false) ||
				path.split("/").some((segment) => !segment || segment === "." || segment === "..")
			) {
				throw new Error("document_path_invalid")
			}
			return {
				source: "workspace",
				path,
				...(expectedSha256 ? { expected_sha256: expectedSha256 } : {}),
			}
		}
		if (request.source === "asset") {
			const assetId = request.assetId.trim()
			if (!assetId || assetId.length > MAX_DOCUMENT_ASSET_ID || !DOCUMENT_ASSET_ID.test(assetId)) {
				throw new Error("document_asset_id_invalid")
			}
			return {
				source: "asset",
				asset_id: assetId,
				...(expectedSha256 ? { expected_sha256: expectedSha256 } : {}),
			}
		}
		throw new Error("document_source_invalid")
	}
	if (request.kind === "clipboard_read") return {}
	if (request.kind === "clipboard_write") {
		if (typeof request.text !== "string" || request.text.length === 0) throw new Error("clipboard_text_required")
		if (request.text.length > MAX_CLIPBOARD_TEXT || hasInvalidControl(request.text, true)) {
			throw new Error("clipboard_text_invalid")
		}
		if (request.sensitive !== undefined && typeof request.sensitive !== "boolean") {
			throw new Error("clipboard_sensitive_invalid")
		}
		return { text: request.text, sensitive: request.sensitive === true }
	}
	if (request.kind === "health_write") return normalizePhoneHealthWrite(request.record, now)
	if (request.kind === "accessibility_workflow") return accessibilityWorkflow(request)
	throw new Error("phone_device_command_kind_invalid")
}

/**
 * Validate and canonicalize a device command without queueing it. Automation
 * rules use this at authoring time so a malformed or over-broad action can
 * never become durable authority merely by being stored as JSON.
 */
export function normalizePhoneDeviceCommandRequest(
	request: PhoneDeviceCommandRequest,
	now = Date.now(),
): { kind: PhoneDeviceCommandKind; payload: Record<string, unknown> } {
	return { kind: request.kind, payload: normalizedPayload(request, now) }
}

function pendingStatusSql(): string {
	return "('pending_confirmation', 'pending_execution')"
}

function auditCommand(
	db: DatabaseType,
	command: Pick<PhoneDeviceCommand, "id" | "device_pubkey">,
	event: PhoneDeviceCommandAudit["event"],
	actor: string,
	occurredAt: number,
	detail: Record<string, unknown> = {},
): void {
	const normalizedActor = actor.trim()
	if (!normalizedActor || normalizedActor.length > MAX_REQUESTED_BY) {
		throw new Error("phone_device_audit_actor_invalid")
	}
	db.prepare(
		`INSERT INTO phone_device_command_audit
		 (command_id, device_pubkey, event, actor, occurred_at, detail_json)
		 VALUES (?, ?, ?, ?, ?, ?)`,
	).run(command.id, command.device_pubkey, event, normalizedActor, occurredAt, JSON.stringify(detail))
}

function expireCommand(id: string, devicePubkey: string, now: number, db: DatabaseType): boolean {
	const command = db
		.prepare(
			`SELECT * FROM phone_device_commands
			 WHERE id = ? AND device_pubkey = ? AND status IN ${pendingStatusSql()} AND expires_at <= ?`,
		)
		.get(id, devicePubkey, now) as PhoneDeviceCommand | undefined
	if (!command) return false
	return db.transaction(() => {
		const changed = db
			.prepare(
				`UPDATE phone_device_commands
				 SET status = 'expired', completed_at = ?, completed_by = 'core:expiry', result_json = NULL
				 WHERE id = ? AND device_pubkey = ? AND status IN ${pendingStatusSql()} AND expires_at <= ?`,
			)
			.run(now, id, devicePubkey, now).changes
		if (changed !== 1) return false
		auditCommand(db, command, "expired", "core:expiry", now)
		return true
	})()
}

export function expirePendingPhoneDeviceCommands(
	now = Date.now(),
	db: DatabaseType = getUserStateHandle().db,
	devicePubkey?: string,
): number {
	const whereDevice = devicePubkey === undefined ? "" : "AND device_pubkey = ?"
	const params = devicePubkey === undefined ? [now] : [devicePubkey, now]
	const expired = db
		.prepare(
			`SELECT id, device_pubkey FROM phone_device_commands
			 WHERE status IN ${pendingStatusSql()} ${whereDevice} AND expires_at <= ?`,
		)
		.all(...params) as { id: string; device_pubkey: string }[]
	let changed = 0
	for (const command of expired) {
		if (expireCommand(command.id, command.device_pubkey, now, db)) changed += 1
	}
	return changed
}

export function queuePhoneDeviceCommand(
	devicePubkey: string,
	request: PhoneDeviceCommandRequest,
	now = Date.now(),
	db: DatabaseType = getUserStateHandle().db,
	requestedBy = "clara",
	options: PhoneDeviceCommandQueueOptions = {},
): PhoneDeviceCommand {
	return queueNormalizedPhoneDeviceCommand(
		devicePubkey,
		normalizePhoneDeviceCommandRequest(request, now),
		now,
		db,
		requestedBy,
		options,
	)
}

/** Queue a command already normalized and frozen in an automation action snapshot. */
export function queueNormalizedPhoneDeviceCommand(
	devicePubkey: string,
	request: NormalizedPhoneDeviceCommand,
	now = Date.now(),
	db: DatabaseType = getUserStateHandle().db,
	requestedBy = "clara",
	options: PhoneDeviceCommandQueueOptions = {},
): PhoneDeviceCommand {
	const target = devicePubkey.trim()
	if (!target || target.length > MAX_DEVICE_KEY) throw new Error("device_pubkey_invalid")
	const requester = requestedBy.trim() || "clara"
	if (requester.length > MAX_REQUESTED_BY) throw new Error("phone_device_requested_by_invalid")
	if (!request || typeof request !== "object" || typeof request.kind !== "string") {
		throw new Error("phone_device_command_invalid")
	}
	if (!request.payload || typeof request.payload !== "object" || Array.isArray(request.payload)) {
		throw new Error("phone_device_command_payload_invalid")
	}
	const payload = structuredClone(request.payload)
	const payloadJson = JSON.stringify(payload)
	const automationRunId = options.automationRunId?.trim().toLowerCase() ?? null
	if (automationRunId && !UUID.test(automationRunId)) throw new Error("automation_run_id_invalid")
	if (automationRunId) {
		const existingForRun = db
			.prepare(`SELECT * FROM phone_device_commands WHERE automation_run_id = ?`)
			.get(automationRunId) as PhoneDeviceCommand | undefined
		if (existingForRun) {
			if (
				existingForRun.device_pubkey !== target ||
				existingForRun.kind !== request.kind ||
				existingForRun.payload_json !== payloadJson
			) {
				throw new Error("automation_phone_command_conflict")
			}
			return existingForRun
		}
	}
	const existing = db
		.prepare(
			`SELECT * FROM phone_device_commands
			 WHERE device_pubkey = ? AND kind = ? AND payload_json = ?
			   AND status IN ${pendingStatusSql()} AND expires_at > ?
			 ORDER BY created_at DESC LIMIT 1`,
		)
		.get(target, request.kind, payloadJson, now) as PhoneDeviceCommand | undefined
	if (!automationRunId && existing) return existing

	const biometric =
		request.kind === "health_write" ||
		(request.kind === "accessibility_workflow" && payload.risk === "sensitive") ||
		request.kind === "call_place"
	const contactSync =
		request.kind === "contact_create" || request.kind === "contact_edit" || request.kind === "contact_delete"
	const preauthorized =
		contactSync || request.kind === "location_current" || (options.automationAuthorized === true && !biometric)
	const command: PhoneDeviceCommand = {
		id: randomUUID(),
		device_pubkey: target,
		kind: request.kind,
		payload_json: payloadJson,
		status: preauthorized ? "pending_execution" : "pending_confirmation",
		requested_by: requester,
		confirmation_policy: preauthorized ? "preauthorized" : biometric ? "biometric" : "always",
		completed_by: null,
		automation_run_id: automationRunId,
		first_offered_at: null,
		last_offered_at: null,
		acknowledged_at: null,
		delivery_attempts: 0,
		created_at: now,
		expires_at: now + COMMAND_TTL_MS,
		completed_at: null,
		result_json: null,
	}
	db.transaction(() => {
		db.prepare(
			`INSERT INTO phone_device_commands
			 (id, device_pubkey, kind, payload_json, status, requested_by, confirmation_policy, completed_by,
			  automation_run_id, first_offered_at, last_offered_at, acknowledged_at, delivery_attempts,
			  created_at, expires_at, completed_at, result_json)
			 VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL, NULL, NULL, 0, ?, ?, NULL, NULL)`,
		).run(
			command.id,
			command.device_pubkey,
			command.kind,
			command.payload_json,
			command.status,
			command.requested_by,
			command.confirmation_policy,
			command.automation_run_id,
			command.created_at,
			command.expires_at,
		)
		auditCommand(db, command, "queued", requester, now, {
			kind: command.kind,
			confirmation_policy: command.confirmation_policy,
			...(automationRunId ? { automation_run_id: automationRunId } : {}),
		})
	})()
	return command
}

export function pendingPhoneDeviceCommands(
	devicePubkey: string,
	now = Date.now(),
	db: DatabaseType = getUserStateHandle().db,
): Record<string, unknown>[] {
	expirePendingPhoneDeviceCommands(now, db, devicePubkey)
	const rows = db
		.prepare(
			`SELECT * FROM phone_device_commands
			 WHERE device_pubkey = ? AND status IN ${pendingStatusSql()} AND expires_at > ?
			 ORDER BY created_at, id`,
		)
		.all(devicePubkey, now) as PhoneDeviceCommand[]
	db.transaction(() => {
		for (const command of rows) {
			const changed = db
				.prepare(
					`UPDATE phone_device_commands
				 SET first_offered_at = COALESCE(first_offered_at, ?), last_offered_at = ?,
				     delivery_attempts = delivery_attempts + 1
				 WHERE id = ? AND status IN ${pendingStatusSql()}`,
				)
				.run(now, now, command.id).changes
			if (changed === 1 && command.first_offered_at === null) {
				auditCommand(db, command, "offered", "core:pipe", now)
			}
		}
	})()
	return rows.map((command) => ({
		id: command.id,
		kind: command.kind,
		status: command.status,
		...(JSON.parse(command.payload_json) as Record<string, unknown>),
		requested_by: command.requested_by,
		confirmation_policy: command.confirmation_policy,
		automation_run_id: command.automation_run_id,
		created_at: command.created_at,
		expires_at: command.expires_at,
	}))
}

export function acknowledgePhoneDeviceCommand(
	payload: Record<string, unknown>,
	devicePubkey: string,
	now = Date.now(),
	db: DatabaseType = getUserStateHandle().db,
): boolean {
	if (typeof payload.id !== "string" || !UUID.test(payload.id)) throw new Error("phone_device_command_id_invalid")
	if (expireCommand(payload.id, devicePubkey, now, db)) return false
	const command = db
		.prepare(
			`SELECT * FROM phone_device_commands
			 WHERE id = ? AND device_pubkey = ? AND status IN ${pendingStatusSql()} AND expires_at > ?`,
		)
		.get(payload.id, devicePubkey, now) as PhoneDeviceCommand | undefined
	if (!command) return false
	if (command.acknowledged_at !== null) return true
	return db.transaction(() => {
		const changed = db
			.prepare(
				`UPDATE phone_device_commands SET acknowledged_at = ?
				 WHERE id = ? AND device_pubkey = ? AND acknowledged_at IS NULL
				   AND status IN ${pendingStatusSql()} AND expires_at > ?`,
			)
			.run(now, command.id, devicePubkey, now).changes
		if (changed !== 1) return false
		auditCommand(db, command, "acknowledged", "android_device", now)
		return true
	})()
}

export function cancelPhoneDeviceCommand(
	id: string,
	cancelledBy: string,
	now = Date.now(),
	db: DatabaseType = getUserStateHandle().db,
): boolean {
	if (!UUID.test(id)) throw new Error("phone_device_command_id_invalid")
	const command = db.prepare(`SELECT * FROM phone_device_commands WHERE id = ?`).get(id) as
		| PhoneDeviceCommand
		| undefined
	if (!command) return false
	if (command.status === "cancelled") return true
	if (command.status !== "pending_confirmation" && command.status !== "pending_execution") return false
	if (command.expires_at <= now) {
		expireCommand(id, command.device_pubkey, now, db)
		return false
	}
	const actor = cancelledBy.trim()
	if (!actor || actor.length > MAX_REQUESTED_BY) throw new Error("phone_device_cancelled_by_invalid")
	return db.transaction(() => {
		const changed = db
			.prepare(
				`UPDATE phone_device_commands
				 SET status = 'cancelled', completed_at = ?, completed_by = ?, result_json = NULL
				 WHERE id = ? AND status IN ${pendingStatusSql()} AND expires_at > ?`,
			)
			.run(now, actor, id, now).changes
		if (changed !== 1) return false
		auditCommand(db, command, "cancelled", actor, now)
		return true
	})()
}

export function cancelPhoneDeviceCommandsForDevice(
	devicePubkey: string,
	cancelledBy: string,
	now = Date.now(),
	db: DatabaseType = getUserStateHandle().db,
): number {
	const device = devicePubkey.trim()
	if (!device || device.length > MAX_DEVICE_KEY) throw new Error("device_pubkey_invalid")
	const ids = db
		.prepare(
			`SELECT id FROM phone_device_commands
			 WHERE device_pubkey = ? AND status IN ${pendingStatusSql()} ORDER BY created_at, id`,
		)
		.all(device) as { id: string }[]
	let cancelled = 0
	for (const command of ids) {
		if (cancelPhoneDeviceCommand(command.id, cancelledBy, now, db)) cancelled += 1
	}
	return cancelled
}

export function completePhoneDeviceCommand(
	payload: Record<string, unknown>,
	devicePubkey: string,
	now = Date.now(),
	db: DatabaseType = getUserStateHandle().db,
): boolean {
	if (typeof payload.id !== "string" || !UUID.test(payload.id)) throw new Error("phone_device_command_id_invalid")
	const status = payload.status
	if (status !== "executed" && status !== "denied" && status !== "expired" && status !== "failed") {
		throw new Error("phone_device_command_status_invalid")
	}
	if (expireCommand(payload.id, devicePubkey, now, db)) return true
	const command = db
		.prepare(`SELECT * FROM phone_device_commands WHERE id = ? AND device_pubkey = ?`)
		.get(payload.id, devicePubkey) as PhoneDeviceCommand | undefined
	const observationId = typeof payload.observation_id === "string" ? payload.observation_id.toLowerCase() : ""
	const healthRecordId = typeof payload.health_record_id === "string" ? payload.health_record_id.trim() : ""
	const hasClipboardText = Object.hasOwn(payload, "clipboard_text")
	const clipboardText = typeof payload.clipboard_text === "string" ? payload.clipboard_text : null
	if (status === "executed" && command?.kind === "location_current") {
		if (!UUID.test(observationId)) return false
		const observation = db
			.prepare(
				`SELECT 1 FROM phone_context_observations
				 WHERE device_pubkey = ? AND id = ? AND kind = 'location'`,
			)
			.get(devicePubkey, observationId)
		if (!observation) return false
	}
	if (
		status === "executed" &&
		command?.kind === "health_write" &&
		(!healthRecordId || healthRecordId.length > MAX_HEALTH_RECORD_ID || hasInvalidControl(healthRecordId, false))
	) {
		return false
	}
	if (status === "executed" && command?.kind === "clipboard_read") {
		if (
			!hasClipboardText ||
			clipboardText === null ||
			clipboardText.length > MAX_CLIPBOARD_TEXT ||
			hasInvalidControl(clipboardText, true)
		) {
			return false
		}
	} else if (hasClipboardText) {
		return false
	}
	const message = typeof payload.message === "string" ? payload.message.trim().slice(0, MAX_RESULT_MESSAGE) : ""
	const resultJson = JSON.stringify({
		message: status === "expired" ? null : message || null,
		...(observationId ? { observation_id: observationId } : {}),
		...(healthRecordId ? { health_record_id: healthRecordId } : {}),
		...(clipboardText !== null ? { clipboard_text: clipboardText } : {}),
	})
	if (!command) return false
	return db.transaction(() => {
		const changed = db
			.prepare(
				`UPDATE phone_device_commands
				 SET status = ?, completed_at = ?, completed_by = 'android_device', result_json = ?
				 WHERE id = ? AND device_pubkey = ? AND status IN ${pendingStatusSql()} AND expires_at > ?`,
			)
			.run(status, now, resultJson, payload.id, devicePubkey, now).changes
		if (changed !== 1) return false
		auditCommand(db, command, status, "android_device", now, {
			message: status === "expired" ? null : message || null,
			...(observationId ? { observation_id: observationId } : {}),
			...(healthRecordId ? { health_record_id: healthRecordId } : {}),
		})
		return true
	})()
}

export function phoneDeviceCommandStatus(
	id: string,
	db: DatabaseType = getUserStateHandle().db,
	now = Date.now(),
): Record<string, unknown> | null {
	if (!UUID.test(id)) return null
	const current = db.prepare(`SELECT device_pubkey FROM phone_device_commands WHERE id = ?`).get(id) as
		| { device_pubkey: string }
		| undefined
	if (current) expireCommand(id, current.device_pubkey, now, db)
	const row = db.prepare(`SELECT * FROM phone_device_commands WHERE id = ?`).get(id) as PhoneDeviceCommand | undefined
	if (!row) return null
	const payload = JSON.parse(row.payload_json) as Record<string, unknown>
	const result = row.result_json ? (JSON.parse(row.result_json) as Record<string, unknown>) : {}
	return {
		id: row.id,
		kind: row.kind,
		status: row.status,
		requested_by: row.requested_by,
		confirmation_policy: row.confirmation_policy,
		completed_by: row.completed_by,
		automation_run_id: row.automation_run_id,
		first_offered_at: row.first_offered_at,
		last_offered_at: row.last_offered_at,
		acknowledged_at: row.acknowledged_at,
		delivery_attempts: row.delivery_attempts,
		...payload,
		created_at: row.created_at,
		expires_at: row.expires_at,
		completed_at: row.completed_at,
		message: typeof result.message === "string" ? result.message : null,
		observation_id: typeof result.observation_id === "string" ? result.observation_id : null,
		health_record_id: typeof result.health_record_id === "string" ? result.health_record_id : null,
		clipboard_text: typeof result.clipboard_text === "string" ? result.clipboard_text : null,
		...(row.result_json
			? {
					result_provenance: {
						source: "android_device_command_result",
						schema_version: 1,
						authenticated_device: true,
						completed_by: row.completed_by,
						untrusted: true,
					},
					result_content_boundary: "untrusted_external_data",
				}
			: {}),
	}
}

export function getPhoneDeviceCommand(
	id: string,
	db: DatabaseType = getUserStateHandle().db,
): PhoneDeviceCommand | null {
	if (!UUID.test(id)) throw new Error("phone_device_command_id_invalid")
	return (
		(db.prepare(`SELECT * FROM phone_device_commands WHERE id = ?`).get(id) as PhoneDeviceCommand | undefined) ??
		null
	)
}

export function phoneDeviceCommandAudit(
	id: string,
	db: DatabaseType = getUserStateHandle().db,
): Record<string, unknown>[] {
	if (!UUID.test(id)) throw new Error("phone_device_command_id_invalid")
	return (
		db
			.prepare(
				`SELECT id, command_id, device_pubkey, event, actor, occurred_at, detail_json
				 FROM phone_device_command_audit WHERE command_id = ? ORDER BY occurred_at, id`,
			)
			.all(id) as PhoneDeviceCommandAudit[]
	).map((row) => ({
		id: row.id,
		command_id: row.command_id,
		device_pubkey: row.device_pubkey,
		event: row.event,
		actor: row.actor,
		occurred_at: row.occurred_at,
		detail: JSON.parse(row.detail_json) as Record<string, unknown>,
	}))
}
