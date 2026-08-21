/**
 * DHT announcer (M5) — STUB.
 *
 * Will announce the box's endpoints (v6, v4:port, punch port) as signed
 * records under SHA1(box pubkey) on the public torrent DHT (~120s TTL,
 * re-announce on address change). The phone side (find_value + signature
 * verify + 10-min age tolerance) lives in the app's :core module.
 *
 * DHT failure is non-catastrophic by design: the Tor floor + the doorbell-
 * carried endpoint (FCM/Telegram nudge) keep the pipe reachable without it.
 */

export interface DhtEndpoint {
	v6?: string
	v4?: string
	port: number
	punchPort?: number
}

export function startDhtAnnouncer(_endpoints: () => DhtEndpoint): void {
	// M5. No-op in M3 — discovery is not yet used (LAN pairing via QR only).
}

export function stopDhtAnnouncer(): void {
	// M5.
}
