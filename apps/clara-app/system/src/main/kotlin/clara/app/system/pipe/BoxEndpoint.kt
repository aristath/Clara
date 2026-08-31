package clara.app.system.pipe

/** The box's client endpoint: Tor onion fallback or Cloudflare WebSocket. */
class BoxEndpoint private constructor(
	val transport: Transport,
	val onion: String?,
	val port: Int,
	val wsUrl: String?,
	val accessUser: String?,
	val bearerToken: String?,
) {
	constructor(onion: String, port: Int) : this(Transport.TOR, onion, port, null, null, null)

	init {
		when (transport) {
			Transport.TOR -> {
				require(onion != null && ONION.matches(onion)) { "Clara endpoint must be a v3 onion address" }
				require(port in 1..65535) { "Clara endpoint port is invalid" }
			}
			Transport.CLOUDFLARE -> {
				require(!wsUrl.isNullOrBlank() && WSS.matches(wsUrl)) { "Clara Cloudflare endpoint must be a wss URL" }
				require(!accessUser.isNullOrBlank()) { "Clara Cloudflare user is required" }
				require(!bearerToken.isNullOrBlank()) { "Clara Cloudflare bearer token is required" }
			}
		}
	}

	val routeName: String
		get() = when (transport) {
			Transport.TOR -> "TOR"
			Transport.CLOUDFLARE -> "CLOUDFLARE"
		}

	enum class Transport {
		TOR,
		CLOUDFLARE,
	}

	companion object {
		val ONION = Regex("^[a-z2-7]{56}\\.onion$")
		private val WSS = Regex("^wss://[A-Za-z0-9.-]+(?::[0-9]{1,5})?/[^\\s]+$")

		fun cloudflare(
			wsUrl: String,
			accessUser: String,
			bearerToken: String,
		): BoxEndpoint = BoxEndpoint(Transport.CLOUDFLARE, null, 443, wsUrl, accessUser, bearerToken)
	}
}
