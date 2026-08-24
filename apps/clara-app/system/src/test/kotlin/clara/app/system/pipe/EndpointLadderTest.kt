package clara.app.system.pipe

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Test

class EndpointLadderTest {
	@Test
	fun `local route is tried before the private onion route`() {
		val routes =
			EndpointLadder.pairing(
				"192.168.1.50",
				4100,
				"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.onion",
			)

		assertEquals(listOf(BoxEndpoint.Rung.LAN_V4, BoxEndpoint.Rung.TOR), routes.map { it.rung })
		assertEquals("192.168.1.50", routes.first().host)
	}

	@Test
	fun `public and ipv6 hints are classified without dns lookup`() {
		assertEquals(BoxEndpoint.Rung.DIRECT_V4, EndpointLadder.pairing("203.0.113.8", 4100, null).single().rung)
		val ipv6 = EndpointLadder.pairing("2001:db8::7", 4100, null).single()
		assertEquals(BoxEndpoint.Rung.DIRECT_V6, ipv6.rung)
		assertEquals("[2001:db8::7]", ipv6.host)
	}

	@Test
	fun `duplicate onion hint is emitted once`() {
		val onion = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.onion"
		assertEquals(1, EndpointLadder.pairing(onion, 4100, onion).size)
	}
}
