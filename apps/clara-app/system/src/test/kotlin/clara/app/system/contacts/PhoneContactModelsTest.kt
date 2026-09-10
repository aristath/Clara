package clara.app.system.contacts

import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNotNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class PhoneContactModelsTest {
	@Test
	fun providerFingerprintIsOrderIndependentAndChangesWithProviderStructure() {
		val original = phoneContactProviderFingerprint("lookup", 100, listOf(2L, 1L), listOf(20L to 2L, 10L to 1L))
		assertEquals(original, phoneContactProviderFingerprint("lookup", 100, listOf(1L, 2L), listOf(10L to 1L, 20L to 2L)))
		assertFalse(original == phoneContactProviderFingerprint("lookup", 100, listOf(1L, 2L), listOf(10L to 2L, 20L to 2L)))
		assertFalse(original == phoneContactProviderFingerprint("lookup", 100, listOf(1L), listOf(10L to 1L, 20L to 2L)))
	}

	@Test
	fun requestedMimeTypesContainOnlyExplicitlyApprovedFields() {
		assertEquals(
			setOf(ContactMimeTypes.NAME, ContactMimeTypes.PHONE, ContactMimeTypes.NOTE),
			requestedContactMimeTypes(setOf(PhoneContactField.NAMES, PhoneContactField.PHONE_NUMBERS, PhoneContactField.NOTES)),
		)
		assertTrue(requestedContactMimeTypes(emptySet()).isEmpty())
	}

	@Test
	fun approvedNotesAreIncludedInTheServerPayload() {
		val result =
			phoneContactPayloads(
				listOf(PhoneContactHeader(9, "content://lookup/note/9", "Noted", 10)),
				listOf(PhoneContactDataRow(9, ContactMimeTypes.NOTE, mapOf(1 to "Remember this"))),
				setOf(PhoneContactField.NOTES),
				observedAt = 11,
			) { "00000000-0000-4000-8000-000000000009" }.single().payload

		assertEquals("Remember this", result["notes"]?.jsonPrimitive?.content)
	}

	@Test
	fun longNotesAreNeverSilentlyTruncated() {
		val note = "  " + "n".repeat(8_000) + "\n"
		val result =
			phoneContactPayloads(
				listOf(PhoneContactHeader(9, "content://lookup/note/9", "Noted", 10)),
				listOf(PhoneContactDataRow(9, ContactMimeTypes.NOTE, mapOf(1 to note))),
				setOf(PhoneContactField.NOTES),
				observedAt = 11,
			) { "00000000-0000-4000-8000-000000000009" }.single().payload

		assertEquals(note, result["notes"]?.jsonPrimitive?.content)
	}

	@Test
	fun providerObservationRequiresActiveConsentAndBroadReadPermission() {
		assertTrue(shouldObservePhoneContactProvider(consented = true, enabled = true, readGranted = true))
		assertFalse(shouldObservePhoneContactProvider(consented = true, enabled = true, readGranted = false))
		assertFalse(shouldObservePhoneContactProvider(consented = true, enabled = false, readGranted = true))
		assertFalse(shouldObservePhoneContactProvider(consented = false, enabled = true, readGranted = true))
	}

	@Test
	fun providerRowsBecomeTheStrictScopedProtocolShape() {
		val header = PhoneContactHeader(42, "content://lookup/alice/42", " Alice Example ", 90)
		val rows =
			listOf(
				PhoneContactDataRow(
					42,
					ContactMimeTypes.NAME,
					mapOf(2 to "Alice", 3 to "Example", 7 to "A-li-si"),
				),
				PhoneContactDataRow(
					42,
					ContactMimeTypes.PHONE,
					mapOf(1 to "+30 210 000", 2 to "2", 3 to "Mobile", 4 to "+30210000"),
					isPrimary = true,
				),
				PhoneContactDataRow(42, ContactMimeTypes.EMAIL, mapOf(1 to "alice@example.com")),
				PhoneContactDataRow(42, ContactMimeTypes.EVENT, mapOf(1 to "--02-03", 2 to "3")),
				PhoneContactDataRow(42, ContactMimeTypes.EVENT, mapOf(1 to "2026-01-01", 2 to "1")),
			)
		val result =
			phoneContactPayloads(
				listOf(header),
				rows,
				setOf(PhoneContactField.NAMES, PhoneContactField.PHONE_NUMBERS, PhoneContactField.BIRTHDAYS),
				observedAt = 100,
			) { "00000000-0000-4000-8000-000000000001" }.single().payload

		assertEquals("Alice Example", result["displayName"]?.jsonPrimitive?.content)
		assertEquals("Alice", result["name"]?.jsonObject?.get("given")?.jsonPrimitive?.content)
		assertEquals("+30210000", result["phones"]?.jsonArray?.single()?.jsonObject?.get("normalizedNumber")?.jsonPrimitive?.content)
		assertEquals("--02-03", result["birthdays"]?.jsonArray?.single()?.jsonObject?.get("date")?.jsonPrimitive?.content)
		assertFalse("emails" in result)
		assertFalse("photo" in result)
	}

	@Test
	fun invalidRowsAreDroppedAndSmallPhotosAreDigestBound() {
		val header = PhoneContactHeader(7, "content://lookup/bob/7", "", 0)
		val png = byteArrayOf(0x89.toByte(), 0x50, 0x4e, 0x47, 1, 2, 3)
		val result =
			phoneContactPayloads(
				listOf(header),
				listOf(
					PhoneContactDataRow(7, ContactMimeTypes.EMAIL, mapOf(1 to "   ")),
					PhoneContactDataRow(7, ContactMimeTypes.EVENT, mapOf(1 to "not-a-date", 2 to "3")),
					PhoneContactDataRow(7, ContactMimeTypes.PHOTO, blob = png),
				),
				setOf(PhoneContactField.EMAIL_ADDRESSES, PhoneContactField.BIRTHDAYS, PhoneContactField.PHOTOS),
				observedAt = 10,
			) { "00000000-0000-4000-8000-000000000002" }.single().payload

		assertEquals("Unnamed contact", result["displayName"]?.jsonPrimitive?.content)
		assertTrue(result["emails"]?.jsonArray?.isEmpty() == true)
		assertTrue(result["birthdays"]?.jsonArray?.isEmpty() == true)
		val photo = result["photo"]?.jsonObject
		assertNotNull(photo)
		assertEquals("image/png", photo?.get("mimeType")?.jsonPrimitive?.content)
		assertEquals(64, photo?.get("sha256")?.jsonPrimitive?.content?.length)
	}

	@Test
	fun narrowingASelectedContactScopeDropsPreviouslyApprovedCachedFields() {
		val cached =
			buildJsonObject {
				put("id", "00000000-0000-4000-8000-000000000003")
				put("schemaVersion", 1)
				put("displayName", "Alice Example")
				put("sourceUpdatedAt", 90)
				put("observedAt", 100)
				put("name", buildJsonObject { put("given", "Alice") })
				put("phones", kotlinx.serialization.json.buildJsonArray { add(buildJsonObject { put("number", "+30 210 000") }) })
				put("emails", kotlinx.serialization.json.buildJsonArray { add(buildJsonObject { put("address", "alice@example.com") }) })
			}

		val scoped = scopedPhoneContactPayload(cached, setOf(PhoneContactField.PHONE_NUMBERS))

		assertEquals("Alice Example", scoped["displayName"]?.jsonPrimitive?.content)
		assertTrue("phones" in scoped)
		assertFalse("name" in scoped)
		assertFalse("emails" in scoped)
	}
}
