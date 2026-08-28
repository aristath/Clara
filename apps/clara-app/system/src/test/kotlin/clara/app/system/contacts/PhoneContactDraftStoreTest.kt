package clara.app.system.contacts

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith

class PhoneContactDraftStoreTest {
	private val draft =
		PhoneContactDraft(
			mode = PhoneContactCollectionMode.ALL,
			fields = setOf(PhoneContactField.NAMES, PhoneContactField.PHONE_NUMBERS, PhoneContactField.RELATIONSHIPS),
		)

	@Test
	fun `round trips the exact mode and field authority`() {
		assertEquals(draft, decodePhoneContactDraft(encodePhoneContactDraft(draft)))
	}

	@Test
	fun `rejects unknown versions modes and fields`() {
		assertFailsWith<IllegalArgumentException> {
			decodePhoneContactDraft(encodePhoneContactDraft(draft).replace("\"schemaVersion\":1", "\"schemaVersion\":2"))
		}
		assertFailsWith<IllegalArgumentException> {
			decodePhoneContactDraft(encodePhoneContactDraft(draft).replace("\"all\"", "\"automatic\""))
		}
		assertFailsWith<IllegalArgumentException> {
			decodePhoneContactDraft(encodePhoneContactDraft(draft).replace("\"names\"", "\"private_notes\""))
		}
	}
}
