package clara.app.system.pipe

import java.net.URLDecoder

/**
 * A parsed Clara pairing QR (`clara-pipe://v4`).
 *
 * Everything the phone needs for scan-and-pair: the box identity, the selected
 * transport endpoint, and the one-time pairing token that proves the web
 * session (no PIN or manual entry).
 */
data class PairingInfo(
	val boxPubkeyB64: String,
	val endpoint: BoxEndpoint,
	val pairingToken: String,
	val expiresAt: Long, // epoch ms
) {
	fun expired(now: Long = System.currentTimeMillis()): Boolean = now >= expiresAt

	val url: String
		get() = endpoint.wsUrl
}

/**
 * Parses `clara-pipe://v4?pk=...&url=...&user=...&bearer=...&token=...&exp=...`.
 * Query values are URL-decoded (the box percent-encodes base64's `+/=`).
 * Returns null on anything malformed — the caller shows a friendly error.
 */
object QrPayload {
	private const val V4_PREFIX = "clara-pipe://v4?"
	private val WSS = Regex("^wss://[A-Za-z0-9.-]+(?::[0-9]{1,5})?/[^\\s]+$")
	private val USER = Regex("^[A-Za-z0-9_-]{1,64}$")
	private val TOKEN = Regex("^[A-Za-z0-9_-]{20,256}$")

	fun parse(raw: String): PairingInfo? {
		val trimmed = raw.trim()
		if (!trimmed.startsWith(V4_PREFIX)) return null
		if (trimmed.length > 4096) return null
		val query = trimmed.substring(V4_PREFIX.length)
		val params = LinkedHashMap<String, String>()
		for (pair in query.split("&")) {
			val idx = pair.indexOf('=')
			if (idx <= 0) continue
			val key = decode(pair.substring(0, idx))
			val value = decode(pair.substring(idx + 1))
			if (params.put(key, value) != null) return null
		}
		if (params.keys != ALLOWED_FIELDS) return null
		val pk = params["pk"] ?: return null
		val token = params["token"] ?: return null
		val exp = params["exp"]?.toLongOrNull() ?: return null
		val keyBytes = runCatching { java.util.Base64.getDecoder().decode(pk) }.getOrNull()
		if (
			keyBytes?.size != 32 ||
			!TOKEN.matches(token) ||
			exp <= 0
		) {
			return null
		}
		val url = params["url"]?.takeIf(WSS::matches) ?: return null
		val user = params["user"]?.takeIf(USER::matches) ?: return null
		val bearer = params["bearer"]?.takeIf(TOKEN::matches) ?: return null
		return PairingInfo(
			boxPubkeyB64 = pk,
			endpoint = BoxEndpoint(url, user, bearer),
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

	private val ALLOWED_FIELDS = setOf("pk", "url", "user", "bearer", "token", "exp")
}
