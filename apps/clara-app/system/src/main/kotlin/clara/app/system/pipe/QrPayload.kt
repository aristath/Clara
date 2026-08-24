package clara.app.system.pipe

import java.net.URLDecoder

/**
 * A parsed Clara pairing QR (`clara-pipe://v3`).
 *
 * Everything the phone needs for scan-and-pair: the box identity to pin
 * (TLS trust anchor), the Tor onion (the private global route), the one-time
 * pairing token that proves the web session (no PIN or manual entry), and a
 * LAN endpoint hint. The app tries the fast LAN route first and falls back
 * to Tor; both are authenticated by the same pinned box identity.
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
	private val ONION = Regex("^[a-z2-7]{56}\\.onion$")
	private val TOKEN = Regex("^[A-Za-z0-9_-]{20,256}$")

	fun parse(raw: String): PairingInfo? {
		val trimmed = raw.trim()
		if (!trimmed.startsWith(PREFIX) || trimmed.length > 4096) return null
		val query = trimmed.substring(PREFIX.length)
		val params = LinkedHashMap<String, String>()
		for (pair in query.split("&")) {
			val idx = pair.indexOf('=')
			if (idx <= 0) continue
			val key = decode(pair.substring(0, idx))
			val value = decode(pair.substring(idx + 1))
			if (params.put(key, value) != null) return null
		}
		val pk = params["pk"] ?: return null
		val host = params["host"] ?: return null
		val port = params["port"]?.toIntOrNull() ?: return null
		val token = params["token"] ?: return null
		val exp = params["exp"]?.toLongOrNull() ?: return null
		val onion = params["onion"]?.lowercase()?.takeIf(ONION::matches)
		val keyBytes = runCatching { java.util.Base64.getDecoder().decode(pk) }.getOrNull()
		if (
			keyBytes?.size != 32 ||
			host.isBlank() ||
			host.length > 253 ||
			host.any(Char::isWhitespace) ||
			port !in 1..65535 ||
			!TOKEN.matches(token) ||
			exp <= 0 ||
			(params.containsKey("onion") && onion == null)
		) {
			return null
		}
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
