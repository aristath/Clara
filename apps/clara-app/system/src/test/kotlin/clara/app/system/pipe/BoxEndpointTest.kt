package clara.app.system.pipe

import org.junit.jupiter.api.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith

class BoxEndpointTest {
	private val onion = "a".repeat(56) + ".onion"

	@Test
	fun `accepts only a v3 onion endpoint for tor`() {
		assertEquals(onion, BoxEndpoint(onion, 4100).onion)
		assertEquals(BoxEndpoint.Transport.TOR, BoxEndpoint(onion, 4100).transport)
		assertFailsWith<IllegalArgumentException> { BoxEndpoint("192.168.1.50", 4100) }
		assertFailsWith<IllegalArgumentException> { BoxEndpoint("clara.local", 4100) }
		assertFailsWith<IllegalArgumentException> { BoxEndpoint("short.onion", 4100) }
	}

	@Test
	fun `requires a valid port`() {
		assertFailsWith<IllegalArgumentException> { BoxEndpoint(onion, 0) }
		assertFailsWith<IllegalArgumentException> { BoxEndpoint(onion, 65536) }
	}

	@Test
	fun `accepts cloudflare websocket endpoint`() {
		val endpoint = BoxEndpoint.cloudflare("wss://clara.example.invalid/api/pipe/ws", "user-1", "token_12345678901234567890")

		assertEquals(BoxEndpoint.Transport.CLOUDFLARE, endpoint.transport)
		assertEquals("wss://clara.example.invalid/api/pipe/ws", endpoint.wsUrl)
		assertEquals("user-1", endpoint.accessUser)
		assertFailsWith<IllegalArgumentException> { BoxEndpoint.cloudflare("https://clara.example.invalid/api/pipe/ws", "user-1", "token") }
		assertFailsWith<IllegalArgumentException> { BoxEndpoint.cloudflare("wss://clara.example.invalid/api/pipe/ws", "", "token") }
		assertFailsWith<IllegalArgumentException> { BoxEndpoint.cloudflare("wss://clara.example.invalid/api/pipe/ws", "user-1", "") }
	}
}
