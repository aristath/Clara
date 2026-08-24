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
			"clara-pipe://v3?pk=${encode(key)}&host=192.168.1.4&port=4100&onion=$onion&token=$token&exp=1999999999999"
		val result = assertNotNull(QrPayload.parse(payload))

		assertEquals(key, result.boxPubkeyB64)
		assertEquals("192.168.1.4", result.host)
		assertEquals(4100, result.port)
		assertEquals(onion, result.onion)
		assertEquals(token, result.pairingToken)
		assertFalse(result.expired(1_999_999_999_998))
		assertTrue(result.expired(1_999_999_999_999))
	}

	@Test
	fun `rejects ambiguous and malformed security fields`() {
		val base = "clara-pipe://v3?pk=${encode(key)}&host=box&port=4100&onion=$onion&token=$token&exp=1999999999999"

		assertNull(QrPayload.parse(base.replace("port=4100", "port=0")))
		assertNull(QrPayload.parse(base.replace(encode(key), encode(Base64.getEncoder().encodeToString(ByteArray(31))))))
		assertNull(QrPayload.parse(base.replace(onion, "short.onion")))
		assertNull(QrPayload.parse(base.replace(token, "short")))
		assertNull(QrPayload.parse("$base&host=attacker"))
		assertNull(QrPayload.parse(base.replace("clara-pipe://v3", "https://example.test")))
	}

	private fun encode(value: String): String = URLEncoder.encode(value, StandardCharsets.UTF_8)
}
