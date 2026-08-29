package clara.app.system.security

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class SensitivePayloadCodecInstrumentedTest {
	private lateinit var context: Context

	@Before
	fun reset() {
		context = ApplicationProvider.getApplicationContext()
		SensitivePayloadCodec.clear(context)
	}

	@After
	fun clean() {
		SensitivePayloadCodec.clear(context)
	}

	@Test
	fun bindsCiphertextToItsStorageRecordAndDetectsTampering() {
		val codec = SensitivePayloadCodec(context)
		val encoded = codec.encode("notification:one", "private notification")

		assertFalse(encoded.contains("private notification"))
		assertEquals("private notification", codec.decode("notification:one", encoded))
		assertThrows(IllegalArgumentException::class.java) { codec.decode("notification:two", encoded) }
		val tampered = encoded.dropLast(1) + if (encoded.last() == 'A') "B" else "A"
		assertThrows(IllegalArgumentException::class.java) { codec.decode("notification:one", tampered) }
	}

	@Test
	fun acceptsLegacyPlaintextOnlyForUpgradeMigration() {
		assertEquals("legacy payload", SensitivePayloadCodec(context).decode("notification:legacy", "legacy payload"))
	}

	@Test
	fun clearingThePhoneIdentityAlsoClearsDecryptedPayloadsFromMemory() {
		val encoded = SensitivePayloadCodec(context).encode("notification:one", "private notification")
		assertEquals("private notification", SensitivePayloadCodec(context).decode("notification:one", encoded))

		assertEquals(true, SensitivePayloadCodec.clear(context))
		assertThrows(IllegalArgumentException::class.java) {
			SensitivePayloadCodec(context).decode("notification:one", encoded)
		}
	}
}
