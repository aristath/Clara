package clara.app.system.pipe

import org.junit.jupiter.api.Test
import java.net.URLEncoder
import java.nio.charset.StandardCharsets
import java.util.Base64
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class QrPayloadTest {
	private val key = Base64.getEncoder().encodeToString(ByteArray(32) { it.toByte() })
	private val onion = "a".repeat(56) + ".onion"
	private val token = "pairing_token_1234567890"

	@Test
	fun `parses the same payload from QR and deep link`() {
		val payload =
			"clara-pipe://v3?pk=${encode(key)}&port=4100&onion=$onion&token=$token&exp=1999999999999"
		val result = assertNotNull(QrPayload.parse(payload))

		assertEquals(key, result.boxPubkeyB64)
		assertEquals(BoxEndpoint.Transport.TOR, result.endpoint.transport)
		assertEquals(4100, result.port)
		assertEquals(onion, result.onion)
		assertEquals(token, result.pairingToken)
		assertFalse(result.expired(1_999_999_999_998))
		assertTrue(result.expired(1_999_999_999_999))
	}

	@Test
	fun `rejects ambiguous and malformed security fields`() {
		val base = "clara-pipe://v3?pk=${encode(key)}&port=4100&onion=$onion&token=$token&exp=1999999999999"

		assertNull(QrPayload.parse(base.replace("port=4100", "port=0")))
		assertNull(QrPayload.parse(base.replace(encode(key), encode(Base64.getEncoder().encodeToString(ByteArray(31))))))
		assertNull(QrPayload.parse(base.replace(onion, "short.onion")))
		assertNull(QrPayload.parse(base.replace(token, "short")))
		assertNull(QrPayload.parse("$base&host=192.168.1.4"))
		assertNull(QrPayload.parse(base.replace("&onion=$onion", "")))
		assertNull(QrPayload.parse(base.replace("clara-pipe://v3", "https://example.test")))
	}

	@Test
	fun `parses cloudflare websocket payload`() {
		val url = "wss://clara.example.invalid/api/pipe/ws"
		val payload =
			"clara-pipe://v4?pk=${encode(key)}&url=${encode(url)}&user=user-1&bearer=$token&token=$token&exp=1999999999999"
		val result = assertNotNull(QrPayload.parse(payload))

		assertEquals(key, result.boxPubkeyB64)
		assertEquals(BoxEndpoint.Transport.CLOUDFLARE, result.endpoint.transport)
		assertEquals(url, result.endpoint.wsUrl)
		assertEquals("user-1", result.endpoint.accessUser)
		assertEquals(token, result.endpoint.bearerToken)
		assertEquals(token, result.pairingToken)
	}

	@Test
	fun `rejects malformed cloudflare payloads`() {
		val base =
			"clara-pipe://v4?pk=${encode(key)}&url=${encode("wss://clara.example.invalid/api/pipe/ws")}&user=user-1&bearer=$token&token=$token&exp=1999999999999"

		assertNull(QrPayload.parse(base.replace("wss%3A%2F%2F", "https%3A%2F%2F")))
		assertNull(QrPayload.parse(base.replace("user=user-1", "user=user-1 smith")))
		assertNull(QrPayload.parse(base.replace("bearer=$token", "bearer=short")))
		assertNull(QrPayload.parse("$base&onion=$onion"))
		assertNull(QrPayload.parse(base.replace("&url=${encode("wss://clara.example.invalid/api/pipe/ws")}", "")))
	}

	private fun encode(value: String): String = URLEncoder.encode(value, StandardCharsets.UTF_8)
}
