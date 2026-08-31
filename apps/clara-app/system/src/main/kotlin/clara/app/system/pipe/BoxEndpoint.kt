package clara.app.system.pipe

/** The box's single client endpoint: Cloudflare WebSocket. */
class BoxEndpoint(
	val wsUrl: String,
	val accessUser: String,
	val bearerToken: String,
) {
	init {
		require(WSS.matches(wsUrl)) { "Clara endpoint must be a wss URL" }
		require(USER.matches(accessUser)) { "Clara access user is required" }
		require(bearerToken.isNotBlank()) { "Clara bearer token is required" }
	}

	val routeName: String = "CLOUDFLARE"

	companion object {
		private val WSS = Regex("^wss://[A-Za-z0-9.-]+(?::[0-9]{1,5})?/[^\\s]+$")
		private val USER = Regex("^[A-Za-z0-9_-]{1,64}$")
	}
}
