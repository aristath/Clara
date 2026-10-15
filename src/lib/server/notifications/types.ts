export type MobileNotificationKind = "chat" | "proactive" | "problem"

export interface MobileNotificationInput {
	dedupeKey: string
	kind: MobileNotificationKind
	title: string
	body: string
	destination: string
	entityId?: string | null
	/** Omit to deliver to every paired phone; set to bind delivery to one phone. */
	devicePubkey?: string | null
	silent?: boolean
	createdAt?: number
	expiresAt?: number
}

export interface MobileNotificationRow {
	id: number
	dedupe_key: string
	kind: MobileNotificationKind
	title: string
	body: string
	destination: string
	entity_id: string | null
	target_device_pubkey: string | null
	silent: number
	created_at: number
	expires_at: number
}
