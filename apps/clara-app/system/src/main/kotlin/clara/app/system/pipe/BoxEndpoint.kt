package clara.app.system.pipe

/** The box's sole client endpoint: its v3 onion service. */
data class BoxEndpoint(
	val onion: String,
	val port: Int,
) {
	init {
		require(ONION.matches(onion)) { "Clara endpoint must be a v3 onion address" }
		require(port in 1..65535) { "Clara endpoint port is invalid" }
	}

	private companion object {
		val ONION = Regex("^[a-z2-7]{56}\\.onion$")
	}
}
