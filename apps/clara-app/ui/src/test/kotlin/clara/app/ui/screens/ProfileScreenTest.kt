package clara.app.ui.screens

import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class ProfileScreenTest {
	@Test
	fun `profile draft requires a matching four digit pin`() {
		assertEquals("The PIN must contain exactly four digits", ProfileDraft("User-1", "12", "12").validationError())
		assertEquals("The PINs do not match", ProfileDraft("User-1", "1234", "4321").validationError())
		assertNull(ProfileDraft("User-1", "1234", "1234").validationError())
		assertNull(ProfileDraft("User-1", "", "").validationError())
	}

	@Test
	fun `parsers preserve profile identity and version content`() {
		val profile = parseProfileDetails(buildJsonObject { put("id", "user-1"); put("label", "User-1"); put("pinConfigured", true) })
		val identity = parseIdentityDocument(buildJsonObject { put("soul", "Be Clara"); put("user", "John likes directness") })
		val versions =
			parseIdentityVersions(
				buildJsonObject {
					put(
						"versions",
						buildJsonArray {
							add(buildJsonObject { put("version", 3); put("content", "Earlier"); put("updatedAt", 99L) })
						},
					)
				},
			)

		assertEquals(ProfileDetails("user-1", "User-1", true), profile)
		assertEquals(IdentityDocument("Be Clara", "John likes directness"), identity)
		assertEquals(IdentityVersionRow(3, "Earlier", 99L), versions.single())
		assertTrue(versions.single().content.isNotBlank())
	}
}
