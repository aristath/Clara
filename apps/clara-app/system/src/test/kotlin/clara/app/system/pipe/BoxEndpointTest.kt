package clara.app.system.pipe

import org.junit.jupiter.api.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith

class BoxEndpointTest {
	@Test
	fun `accepts cloudflare websocket endpoint`() {
		val endpoint = BoxEndpoint("wss://clara.aristath.com/api/pipe/ws", "aristath", "token_12345678901234567890")

		assertEquals("wss://clara.aristath.com/api/pipe/ws", endpoint.wsUrl)
		assertEquals("aristath", endpoint.accessUser)
		assertEquals("token_12345678901234567890", endpoint.bearerToken)
		assertEquals("CLOUDFLARE", endpoint.routeName)
		assertFailsWith<IllegalArgumentException> { BoxEndpoint("https://clara.aristath.com/api/pipe/ws", "aristath", "token") }
		assertFailsWith<IllegalArgumentException> { BoxEndpoint("wss://clara.aristath.com/api/pipe/ws", "", "token") }
		assertFailsWith<IllegalArgumentException> { BoxEndpoint("wss://clara.aristath.com/api/pipe/ws", "aristath", "") }
	}
}
