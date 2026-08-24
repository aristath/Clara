package clara.app.system.pipe

/**
 * Builds the ordered set of routes a paired phone may try for one box.
 * Every route is authenticated by the same pinned box key, so LAN addresses
 * remain hints rather than trust decisions.
 */
object EndpointLadder {
	fun pairing(
		host: String,
		port: Int,
		onion: String?,
	): List<BoxEndpoint> {
		val routes = ArrayList<BoxEndpoint>(2)
		val normalizedHost = normalizeHost(host)
		if (normalizedHost.isNotBlank()) {
			routes += BoxEndpoint(normalizedHost, port, classify(normalizedHost))
		}
		val normalizedOnion = onion?.trim()?.lowercase()
		if (!normalizedOnion.isNullOrBlank() && routes.none { it.host.equals(normalizedOnion, ignoreCase = true) }) {
			routes += BoxEndpoint(normalizedOnion, port, BoxEndpoint.Rung.TOR)
		}
		return routes
	}

	fun single(
		host: String,
		port: Int,
		rung: String,
	): BoxEndpoint {
		val normalized = normalizeHost(host)
		return BoxEndpoint(
			normalized,
			port,
			when (rung) {
				"v6" -> BoxEndpoint.Rung.DIRECT_V6
				"v4" -> BoxEndpoint.Rung.DIRECT_V4
				"tor" -> BoxEndpoint.Rung.TOR
				else -> BoxEndpoint.Rung.LAN_V4
			},
		)
	}

	private fun normalizeHost(host: String): String {
		val trimmed = host.trim()
		return if (trimmed.contains(":") && !trimmed.startsWith("[") && !trimmed.endsWith(".onion", true)) {
			"[$trimmed]"
		} else {
			trimmed
		}
	}

	private fun classify(host: String): BoxEndpoint.Rung {
		if (host.endsWith(".onion", true)) return BoxEndpoint.Rung.TOR
		if (host.startsWith("[")) return BoxEndpoint.Rung.DIRECT_V6
		val octets = host.split('.').mapNotNull(String::toIntOrNull)
		if (octets.size == 4 && octets.all { it in 0..255 }) {
			val private =
				octets[0] == 10 ||
					octets[0] == 127 ||
					octets[0] == 169 && octets[1] == 254 ||
					octets[0] == 172 && octets[1] in 16..31 ||
					octets[0] == 192 && octets[1] == 168
			return if (private) BoxEndpoint.Rung.LAN_V4 else BoxEndpoint.Rung.DIRECT_V4
		}
		return BoxEndpoint.Rung.LAN_V4
	}
}
