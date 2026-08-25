package clara.app.system.pipe

import org.junit.jupiter.api.Test
import java.util.Base64
import kotlin.test.assertEquals
import kotlin.test.assertIs
import kotlin.test.assertTrue

class ManualPairingTest {
	private val key = Base64.getEncoder().encodeToString(ByteArray(32) { it.toByte() })
	private val onion = "a".repeat(56) + ".onion"

	@Test
	fun `accepts and normalizes a complete manual recovery`() {
		val result =
			assertIs<ManualPairingValidation.Valid>(
				ManualPairing.validate("  $key  ", " User-1_2 ", " ${onion.uppercase()} ", " 4100 ", "0007"),
			)

		assertEquals(key, result.pairing.boxPubkeyB64)
		assertEquals("user-1_2", result.pairing.user)
		assertEquals(onion, result.pairing.onion)
		assertEquals(4100, result.pairing.port)
		assertEquals("0007", result.pairing.pin)
	}

	@Test
	fun `rejects every malformed security and endpoint field`() {
		assertInvalid("Box public key", ManualPairing.validate("short", "user-1", onion, "4100", "0000"))
		assertInvalid("User", ManualPairing.validate(key, "user-1 smith", onion, "4100", "0000"))
		assertInvalid("Onion address", ManualPairing.validate(key, "user-1", "192.168.1.4", "4100", "0000"))
		assertInvalid("Onion address", ManualPairing.validate(key, "user-1", "clara.local", "4100", "0000"))
		assertInvalid("Port", ManualPairing.validate(key, "user-1", onion, "0", "0000"))
		assertInvalid("Port", ManualPairing.validate(key, "user-1", onion, "65536", "0000"))
		assertInvalid("PIN", ManualPairing.validate(key, "user-1", onion, "4100", "123"))
		assertInvalid("PIN", ManualPairing.validate(key, "user-1", onion, "4100", "12x4"))
	}

	private fun assertInvalid(
		field: String,
		result: ManualPairingValidation,
	) {
		val invalid = assertIs<ManualPairingValidation.Invalid>(result)
		assertTrue(invalid.message.startsWith(field))
	}
}
