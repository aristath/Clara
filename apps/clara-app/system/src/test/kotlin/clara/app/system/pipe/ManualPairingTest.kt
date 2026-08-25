package clara.app.system.pipe

import org.junit.jupiter.api.Test
import java.util.Base64
import kotlin.test.assertEquals
import kotlin.test.assertIs
import kotlin.test.assertTrue

class ManualPairingTest {
	private val key = Base64.getEncoder().encodeToString(ByteArray(32) { it.toByte() })

	@Test
	fun `accepts and normalizes a complete manual recovery`() {
		val result =
			assertIs<ManualPairingValidation.Valid>(
				ManualPairing.validate("  $key  ", " Ari_2 ", " clara.local ", " 4100 ", "0007"),
			)

		assertEquals(key, result.pairing.boxPubkeyB64)
		assertEquals("ari_2", result.pairing.user)
		assertEquals("clara.local", result.pairing.host)
		assertEquals(4100, result.pairing.port)
		assertEquals("0007", result.pairing.pin)
	}

	@Test
	fun `rejects every malformed security and endpoint field`() {
		assertInvalid("Box public key", ManualPairing.validate("short", "ari", "clara.local", "4100", "0000"))
		assertInvalid("User", ManualPairing.validate(key, "ari smith", "clara.local", "4100", "0000"))
		assertInvalid("Host", ManualPairing.validate(key, "ari", "https://clara.local", "4100", "0000"))
		assertInvalid("Host", ManualPairing.validate(key, "ari", "clara..local", "4100", "0000"))
		assertInvalid("Port", ManualPairing.validate(key, "ari", "clara.local", "0", "0000"))
		assertInvalid("Port", ManualPairing.validate(key, "ari", "clara.local", "65536", "0000"))
		assertInvalid("PIN", ManualPairing.validate(key, "ari", "clara.local", "4100", "123"))
		assertInvalid("PIN", ManualPairing.validate(key, "ari", "clara.local", "4100", "12x4"))
	}

	private fun assertInvalid(
		field: String,
		result: ManualPairingValidation,
	) {
		val invalid = assertIs<ManualPairingValidation.Invalid>(result)
		assertTrue(invalid.message.startsWith(field))
	}
}
