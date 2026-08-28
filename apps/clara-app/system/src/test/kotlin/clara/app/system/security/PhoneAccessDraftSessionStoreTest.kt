package clara.app.system.security

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith

class PhoneAccessDraftSessionStoreTest {
	@Test
	fun `round trips every supported access editor`() {
		PhoneAccessDraftEditor.entries.forEach { editor ->
			assertEquals(editor, decodePhoneAccessDraftEditor(encodePhoneAccessDraftEditor(editor)))
		}
	}

	@Test
	fun `rejects unknown versions and editor names`() {
		val encoded = encodePhoneAccessDraftEditor(PhoneAccessDraftEditor.CONTACTS)
		assertFailsWith<IllegalArgumentException> {
			decodePhoneAccessDraftEditor(encoded.replace("\"schemaVersion\":1", "\"schemaVersion\":2"))
		}
		assertFailsWith<IllegalArgumentException> {
			decodePhoneAccessDraftEditor(encoded.replace("\"contacts\"", "\"unknown\""))
		}
	}
}
