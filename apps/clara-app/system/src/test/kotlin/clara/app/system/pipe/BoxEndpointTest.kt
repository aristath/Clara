package clara.app.system.pipe

import org.junit.jupiter.api.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith

class BoxEndpointTest {
	@Test
	fun `accepts cloudflare websocket endpoint`() {
		val endpoint = BoxEndpoint("wss://clara.example.invalid/api/pipe/ws", "user-1", "token_12345678901234567890")

		assertEquals("wss://clara.example.invalid/api/pipe/ws", endpoint.wsUrl)
		assertEquals("user-1", endpoint.accessUser)
		assertEquals("token_12345678901234567890", endpoint.bearerToken)
		assertEquals("CLOUDFLARE", endpoint.routeName)
		assertFailsWith<IllegalArgumentException> { BoxEndpoint("https://clara.example.invalid/api/pipe/ws", "user-1", "token") }
		assertFailsWith<IllegalArgumentException> { BoxEndpoint("wss://clara.example.invalid/api/pipe/ws", "", "token") }
		assertFailsWith<IllegalArgumentException> { BoxEndpoint("wss://clara.example.invalid/api/pipe/ws", "user-1", "") }
	}
}
