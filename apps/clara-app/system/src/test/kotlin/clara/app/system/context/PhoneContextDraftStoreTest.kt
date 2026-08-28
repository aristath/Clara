package clara.app.system.context

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith

class PhoneContextDraftStoreTest {
	private val configuration =
		PhoneContextConfiguration(
			locationMode = PhoneLocationMode.BACKGROUND,
			precision = PhoneLocationPrecision.PRECISE,
			activityEnabled = true,
			deviceStateEnabled = true,
			bluetoothEnabled = true,
			approvedBluetoothDevices = listOf(ApprovedBluetoothDevice("a".repeat(64), "Car audio")),
			retentionDays = 90,
			sampleIntervalMinutes = 60,
		)

	@Test
	fun `round trips every unfinished authority field`() {
		assertEquals(configuration, decodePhoneContextDraft(encodePhoneContextDraft(configuration)))
	}

	@Test
	fun `rejects unknown versions missing fields and unknown enum values`() {
		assertFailsWith<IllegalArgumentException> {
			decodePhoneContextDraft(encodePhoneContextDraft(configuration).replace("\"schemaVersion\":1", "\"schemaVersion\":2"))
		}
		assertFailsWith<IllegalArgumentException> {
			decodePhoneContextDraft(encodePhoneContextDraft(configuration).replace("\"retentionDays\":90,", ""))
		}
		assertFailsWith<IllegalArgumentException> {
			decodePhoneContextDraft(encodePhoneContextDraft(configuration).replace("\"background\"", "\"always\""))
		}
	}
}
