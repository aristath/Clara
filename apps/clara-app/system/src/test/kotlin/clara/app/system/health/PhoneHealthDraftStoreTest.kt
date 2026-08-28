package clara.app.system.health

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith

class PhoneHealthDraftStoreTest {
	private val draft =
		PhoneHealthDraft(
			configuration =
				PhoneHealthConfiguration(
					enabled = true,
					readTypes = setOf("steps", "heart_rate"),
					writeTypes = setOf("weight"),
					historyDays = 365,
					backgroundRead = true,
					retentionDays = 90,
					updatedAt = 123,
				),
			retentionInput = "",
		)

	@Test
	fun `round trips complete authority and an unfinished retention value`() {
		assertEquals(draft, decodePhoneHealthDraft(encodePhoneHealthDraft(draft)))
	}

	@Test
	fun `rejects unknown versions missing fields and unsupported record types`() {
		assertFailsWith<IllegalArgumentException> {
			decodePhoneHealthDraft(encodePhoneHealthDraft(draft).replace("\"schemaVersion\":1", "\"schemaVersion\":2"))
		}
		assertFailsWith<IllegalArgumentException> {
			decodePhoneHealthDraft(encodePhoneHealthDraft(draft).replace("\"historyDays\":365,", ""))
		}
		assertFailsWith<IllegalArgumentException> {
			decodePhoneHealthDraft(encodePhoneHealthDraft(draft).replace("\"steps\"", "\"unknown_private_type\""))
		}
	}
}
