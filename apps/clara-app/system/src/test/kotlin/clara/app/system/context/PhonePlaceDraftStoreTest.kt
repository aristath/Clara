package clara.app.system.context

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith

class PhonePlaceDraftStoreTest {
	private val draft =
		PhonePlaceDraft(
			id = "11111111-1111-4111-8111-111111111111",
			isNew = true,
			nameInput = "Home",
			latitudeInput = "-",
			longitudeInput = "23.",
			radiusInput = "",
			enabled = false,
		)

	@Test
	fun `round trips incomplete raw input without normalizing it`() {
		assertEquals(draft, decodePhonePlaceDraft(encodePhonePlaceDraft(draft)))
	}

	@Test
	fun `rejects unknown schemas malformed booleans and invalid IDs`() {
		val encoded = encodePhonePlaceDraft(draft)
		assertFailsWith<IllegalArgumentException> {
			decodePhonePlaceDraft(encoded.replace("\"schemaVersion\":1", "\"schemaVersion\":2"))
		}
		assertFailsWith<IllegalArgumentException> {
			decodePhonePlaceDraft(encoded.replace("\"isNew\":true", "\"isNew\":\"yes\""))
		}
		assertFailsWith<IllegalArgumentException> {
			decodePhonePlaceDraft(encoded.replace(draft.id, "not-a-uuid"))
		}
	}
}
