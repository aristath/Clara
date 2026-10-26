/** UUID request receipts also work on HTTP LAN origins without randomUUID. */
export function clientUuid(): string {
	const cryptoLike = globalThis.crypto
	if (typeof cryptoLike?.randomUUID === "function") {
		return cryptoLike.randomUUID()
	}
	if (typeof cryptoLike?.getRandomValues === "function") {
		const bytes = new Uint8Array(16)
		cryptoLike.getRandomValues(bytes)
		bytes[6] = (bytes[6] & 0x0f) | 0x40
		bytes[8] = (bytes[8] & 0x3f) | 0x80
		const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, "0"))
		return `${hex.slice(0, 4).join("")}-${hex.slice(4, 6).join("")}-${hex.slice(6, 8).join("")}-${hex.slice(8, 10).join("")}-${hex.slice(10).join("")}`
	}
	throw new Error("Random request identifiers are unavailable in this browser.")
}

export function clientId(prefix = "id"): string {
	const cryptoLike = globalThis.crypto
	if (typeof cryptoLike?.randomUUID === "function" || typeof cryptoLike?.getRandomValues === "function")
		return `${prefix}-${clientUuid()}`
	return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}
