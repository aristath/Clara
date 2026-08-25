package clara.app.system.pipe

import org.junit.jupiter.api.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith

class BoxEndpointTest {
	private val onion = "a".repeat(56) + ".onion"

	@Test
	fun `accepts only a v3 onion endpoint`() {
		assertEquals(onion, BoxEndpoint(onion, 4100).onion)
		assertFailsWith<IllegalArgumentException> { BoxEndpoint("192.168.1.50", 4100) }
		assertFailsWith<IllegalArgumentException> { BoxEndpoint("clara.local", 4100) }
		assertFailsWith<IllegalArgumentException> { BoxEndpoint("short.onion", 4100) }
	}

	@Test
	fun `requires a valid port`() {
		assertFailsWith<IllegalArgumentException> { BoxEndpoint(onion, 0) }
		assertFailsWith<IllegalArgumentException> { BoxEndpoint(onion, 65536) }
	}
}
