package clara.app.system.pipe

import java.net.URLDecoder

/**
 * A parsed Clara pairing QR (`clara-pipe://v3`).
 *
 * Everything the phone needs for scan-and-pair: the box identity to pin
 * (TLS trust anchor), the Tor onion to dial (the global door — works from
 * any network), the one-time pairing token that proves the web session
 * (no PIN, no manual entry), and the LAN endpoint as a hint (manual /
 * advanced paths only).
 */
data class PairingInfo(
	val boxPubkeyB64: String,
	val onion: String?,
	val host: String,
	val port: Int,
	val pairingToken: String,
	val expiresAt: Long, // epoch ms
) {
	fun expired(now: Long = System.currentTimeMillis()): Boolean = now >= expiresAt
}

/**
 * Parses `clara-pipe://v3?pk=...&host=...&port=...&onion=...&token=...&exp=...`.
 * Query values are URL-decoded (the box percent-encodes base64's `+/=`).
 * Returns null on anything malformed — the caller shows a friendly error.
 */
object QrPayload {
	private const val PREFIX = "clara-pipe://v3?"

	fun parse(raw: String): PairingInfo? {
		val trimmed = raw.trim()
		if (!trimmed.startsWith(PREFIX)) return null
		val query = trimmed.substring(PREFIX.length)
		val params = LinkedHashMap<String, String>()
		for (pair in query.split("&")) {
			val idx = pair.indexOf('=')
			if (idx <= 0) continue
			val key = decode(pair.substring(0, idx))
			val value = decode(pair.substring(idx + 1))
			params[key] = value
		}
		val pk = params["pk"] ?: return null
		val host = params["host"] ?: return null
		val port = params["port"]?.toIntOrNull() ?: return null
		val token = params["token"] ?: return null
		val exp = params["exp"]?.toLongOrNull() ?: return null
		val onion = params["onion"]?.takeIf { it.endsWith(".onion") }
		if (pk.length < 43 || host.isEmpty() || token.isEmpty()) return null
		return PairingInfo(
			boxPubkeyB64 = pk,
			onion = onion,
			host = host,
			port = port,
			pairingToken = token,
			expiresAt = exp,
		)
	}

	private fun decode(value: String): String =
		try {
			URLDecoder.decode(value, "UTF-8")
		} catch (_: Exception) {
			value
		}
}
