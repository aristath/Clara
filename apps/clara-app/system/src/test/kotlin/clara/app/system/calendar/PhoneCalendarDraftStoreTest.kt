package clara.app.system.calendar

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith

class PhoneCalendarDraftStoreTest {
	private val draft = PhoneCalendarDraft(setOf("12", "4001", "77"))

	@Test
	fun `round trips the exact selected provider identities`() {
		assertEquals(draft, decodePhoneCalendarDraft(encodePhoneCalendarDraft(draft)))
	}

	@Test
	fun `rejects unknown versions and unsafe provider identities`() {
		assertFailsWith<IllegalArgumentException> {
			decodePhoneCalendarDraft(encodePhoneCalendarDraft(draft).replace("\"schemaVersion\":1", "\"schemaVersion\":2"))
		}
		assertFailsWith<IllegalArgumentException> {
			decodePhoneCalendarDraft(encodePhoneCalendarDraft(draft).replace("\"12\"", "\"bad\\nidentity\""))
		}
	}
}
