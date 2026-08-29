export type PhoneNotificationPriority = "urgent" | "high" | "normal" | "low"
export type PhoneNotificationGroupBy = "app" | "conversation" | "category" | "topic"

export interface NotificationCorrelationData {
	todos: { id: number; title: string; description: string; tags: string[] }[]
	events: { id: number; title: string; description: string }[]
	assets: { id: string; filename: string; source: string | null }[]
	sessions: { id: string; name: string; latest_message: string | null }[]
}

export interface ContextualPhoneNotification extends Record<string, unknown> {
	id: string
	app_name: string
	package_name: string
	priority: PhoneNotificationPriority
	summary: string
	group: { kind: "conversation" | "source"; key: string; label: string }
	correlations: {
		people: { name: string | null; uri: string | null }[]
		todos: { id: number; title: string }[]
		events: { id: number; title: string }[]
		files: { id: string; filename: string; source: string | null }[]
		sessions: { id: string; name: string }[]
		topics: { kind: "travel" | "delivery"; evidence: string[] }[]
	}
}

const STOP_WORDS = new Set([
	"about",
	"after",
	"again",
	"from",
	"have",
	"into",
	"notification",
	"order",
	"that",
	"the",
	"this",
	"with",
])
const PRIORITY_ORDER: Record<PhoneNotificationPriority, number> = { urgent: 0, high: 1, normal: 2, low: 3 }

function object(value: unknown): Record<string, unknown> | null {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null
}

function text(value: unknown): string {
	return typeof value === "string" ? value.trim() : ""
}

function tokens(value: string): Set<string> {
	return new Set(
		value
			.normalize("NFKD")
			.toLocaleLowerCase("en")
			.match(/[\p{L}\p{N}]+/gu)
			?.filter((token) => token.length >= 3 && !STOP_WORDS.has(token)) ?? [],
	)
}

function visibleText(notification: Record<string, unknown>): string {
	const chunks = [
		notification.app_name,
		notification.title,
		notification.text,
		notification.big_text,
		notification.conversation_title,
	]
	for (const person of Array.isArray(notification.people) ? notification.people : []) {
		const row = object(person)
		chunks.push(row?.name, row?.uri)
	}
	for (const message of Array.isArray(notification.messages) ? notification.messages : []) {
		const row = object(message)
		chunks.push(row?.sender, row?.text)
	}
	return chunks.map(text).filter(Boolean).join(" ")
}

function matchesEntity(haystack: string, title: string, detail = ""): boolean {
	const normalizedHaystack = haystack.toLocaleLowerCase("en")
	const normalizedTitle = title.trim().toLocaleLowerCase("en")
	if (normalizedTitle.length >= 5 && normalizedHaystack.includes(normalizedTitle)) return true
	const haystackTokens = tokens(haystack)
	const entityTokens = tokens(`${title} ${detail}`)
	const overlap = [...entityTokens].filter((token) => haystackTokens.has(token))
	return overlap.length >= Math.min(2, entityTokens.size) && overlap.length > 0
}

function priority(notification: Record<string, unknown>): PhoneNotificationPriority {
	if (notification.active === false) return "low"
	const category = text(notification.category).toLocaleLowerCase("en")
	const importance = Number(object(notification.ranking)?.importance ?? 0)
	if (["alarm", "error"].includes(category) || importance >= 5) return "urgent"
	if (["call", "reminder"].includes(category) || importance >= 4) return "high"
	if (importance > 0 && importance <= 2) return "low"
	return "normal"
}

function summary(notification: Record<string, unknown>): string {
	const parts = [text(notification.title), text(notification.text) || text(notification.big_text)].filter(Boolean)
	return [...new Set(parts)].join(" — ").slice(0, 600) || `${text(notification.app_name) || "Android"} notification`
}

function people(notification: Record<string, unknown>): { name: string | null; uri: string | null }[] {
	const found = new Map<string, { name: string | null; uri: string | null }>()
	for (const raw of Array.isArray(notification.people) ? notification.people : []) {
		const row = object(raw)
		const name = text(row?.name) || null
		const uri = text(row?.uri) || null
		if (name || uri)
			found.set(uri?.toLocaleLowerCase("en") ?? `name:${name?.toLocaleLowerCase("en")}`, { name, uri })
	}
	for (const raw of Array.isArray(notification.messages) ? notification.messages : []) {
		const sender = text(object(raw)?.sender) || null
		if (
			sender &&
			![...found.values()].some(
				(person) => person.name?.toLocaleLowerCase("en") === sender.toLocaleLowerCase("en"),
			)
		) {
			found.set(`name:${sender.toLocaleLowerCase("en")}`, { name: sender, uri: null })
		}
	}
	return [...found.values()].slice(0, 20)
}

function topics(value: string): { kind: "travel" | "delivery"; evidence: string[] }[] {
	const lower = value.toLocaleLowerCase("en")
	const definitions: { kind: "travel" | "delivery"; terms: string[] }[] = [
		{
			kind: "travel",
			terms: ["flight", "boarding", "gate", "departure", "arrival", "train", "hotel", "booking", "itinerary"],
		},
		{
			kind: "delivery",
			terms: ["delivery", "delivered", "courier", "parcel", "shipment", "shipped", "tracking", "package"],
		},
	]
	return definitions.flatMap(({ kind, terms }) => {
		const evidence = terms.filter((term) => lower.includes(term))
		return evidence.length > 0 ? [{ kind, evidence: evidence.slice(0, 5) }] : []
	})
}

export function contextualizePhoneNotifications(
	notifications: Record<string, unknown>[],
	data: NotificationCorrelationData,
): ContextualPhoneNotification[] {
	return notifications.map((notification) => {
		const haystack = visibleText(notification)
		const conversation = text(notification.conversation_title)
		const appName = text(notification.app_name) || text(notification.package_name) || "Android"
		const group = conversation
			? { kind: "conversation" as const, key: `conversation:${appName}:${conversation}`, label: conversation }
			: {
					kind: "source" as const,
					key: `source:${text(notification.package_name)}:${text(notification.channel_id)}`,
					label: appName,
				}
		return {
			...notification,
			id: text(notification.id),
			app_name: appName,
			package_name: text(notification.package_name),
			priority: priority(notification),
			summary: summary(notification),
			group,
			correlations: {
				people: people(notification),
				todos: data.todos
					.filter((item) => matchesEntity(haystack, item.title, `${item.description} ${item.tags.join(" ")}`))
					.slice(0, 10)
					.map(({ id, title }) => ({ id, title })),
				events: data.events
					.filter((item) => matchesEntity(haystack, item.title, item.description))
					.slice(0, 10)
					.map(({ id, title }) => ({ id, title })),
				files: data.assets
					.filter((item) => matchesEntity(haystack, item.filename, item.source ?? ""))
					.slice(0, 10)
					.map(({ id, filename, source }) => ({ id, filename, source })),
				sessions: data.sessions
					.filter((item) => matchesEntity(haystack, item.name, item.latest_message ?? ""))
					.slice(0, 10)
					.map(({ id, name }) => ({ id, name })),
				topics: topics(haystack),
			},
		}
	})
}

export function buildPhoneNotificationDigest(
	notifications: ContextualPhoneNotification[],
	groupBy: PhoneNotificationGroupBy,
) {
	const sorted = [...notifications].sort((left, right) => {
		const priorityDifference = PRIORITY_ORDER[left.priority] - PRIORITY_ORDER[right.priority]
		if (priorityDifference !== 0) return priorityDifference
		return Number(right.updated_at ?? 0) - Number(left.updated_at ?? 0)
	})
	const groups = new Map<
		string,
		{
			key: string
			label: string
			count: number
			highest_priority: PhoneNotificationPriority
			notification_ids: string[]
		}
	>()
	for (const item of sorted) {
		const topic = item.correlations.topics[0]?.kind
		const keyAndLabel =
			groupBy === "conversation"
				? [item.group.key, item.group.label]
				: groupBy === "category"
					? [`category:${text(item.category) || "other"}`, text(item.category) || "Other"]
					: groupBy === "topic"
						? [`topic:${topic ?? "other"}`, topic ? `${topic[0].toUpperCase()}${topic.slice(1)}` : "Other"]
						: [`app:${item.app_name}`, item.app_name]
		const existing = groups.get(keyAndLabel[0])
		if (existing) {
			existing.count += 1
			existing.notification_ids.push(item.id)
		} else {
			groups.set(keyAndLabel[0], {
				key: keyAndLabel[0],
				label: keyAndLabel[1],
				count: 1,
				highest_priority: item.priority,
				notification_ids: [item.id],
			})
		}
	}
	return {
		total: sorted.length,
		active: sorted.filter((item) => item.active === true).length,
		untrusted_external_data: true,
		groups: [...groups.values()],
		items: sorted.map((item) => ({
			id: item.id,
			app_name: item.app_name,
			priority: item.priority,
			summary: item.summary,
			updated_at: item.updated_at,
			correlations: item.correlations,
			provenance: item.provenance,
			content_boundary: "untrusted_external_data",
		})),
	}
}
