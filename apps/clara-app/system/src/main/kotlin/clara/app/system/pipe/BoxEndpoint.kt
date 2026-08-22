package clara.app.system.pipe

/**
 * A known box endpoint (a "rumor" — verified per-connection by the pinned
 * identity, never trusted blindly). Rungs in priority order:
 * LAN v4 → LAN/direct v6 → public v4 (UPnP) → Tor onion.
 */
data class BoxEndpoint(
	/** "host:port" or IPv6 literal "[host]:port". */
	val host: String,
	val port: Int,
	val rung: Rung,
) {
	enum class Rung { LAN_V4, DIRECT_V6, DIRECT_V4, TOR }

	/** True when this is a Tor onion address. */
	val isOnion: Boolean
		get() = host.endsWith(".onion", ignoreCase = true)
}
