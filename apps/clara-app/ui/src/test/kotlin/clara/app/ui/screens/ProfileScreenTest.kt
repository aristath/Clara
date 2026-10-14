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
	fun `identity edits include only changed documents and their original versions`() {
		val baseline = IdentityDocument("Soul", "User", 12, 7)
		val payload = identityEditPayload(IdentityDocument("Soul", "Edited user"), baseline)
		assertEquals(buildJsonObject {
			put("user", "Edited user")
			put("expectedVersions", buildJsonObject { put("user", 7) })
		}, payload)
		val draft = ProfileTextDraft(soul = "draft", soulVersion = 12, soulNextVersion = 15)
		assertEquals(draft, parseStoredProfileTextDraft(storedProfileTextDraft(draft)))
	}
	@Test
	fun `queued edits and restores use the server next version after damaged history`() {
		val baseline = parseIdentityDocument(kotlinx.serialization.json.Json.parseToJsonElement(
			"""{"soul":"Recovered soul","user":"User","versions":{"soul":1,"user":2},"nextVersions":{"soul":3,"user":3}}""",
		) as kotlinx.serialization.json.JsonObject)!!
		val first = baseline.withQueuedContent(nextSoul = "First edit")
		assertEquals(3, first.soulVersion)
		assertEquals(4, first.soulNextVersion)
		assertEquals(2, first.userVersion)
		val second = identityEditPayload(IdentityDocument("Second edit", "User"), first)
		assertEquals(buildJsonObject { put("soul", 3) }, second["expectedVersions"])
		val restored = baseline.withQueuedContent(nextSoul = baseline.soul, restoredTarget = "soul")
		assertEquals(3, restored.soulVersion)
		assertEquals(4, restored.soulNextVersion)
	}
	@Test
	fun `reviewing latest identity preserves legacy and stale draft text with the reviewed versions`() {
		val latest = IdentityDocument("Server soul", "Server user", 8, 4, 10, 5)
		for (draft in listOf(ProfileTextDraft(soul = "My soul", user = "My user"), ProfileTextDraft(soul = "My soul", user = "My user", soulVersion = 1, userVersion = 1))) {
			val reviewed = identityTextDraft(draft.soul!!, draft.user!!, latest)
			val durable = parseStoredProfileTextDraft(storedProfileTextDraft(reviewed))!!
			assertEquals("My soul", durable.soul)
			assertEquals("My user", durable.user)
			assertEquals(8, durable.soulVersion)
			assertEquals(10, durable.soulNextVersion)
			assertEquals(4, durable.userVersion)
			val payload = identityEditPayload(IdentityDocument(durable.soul!!, durable.user!!), latest)
			assertEquals(buildJsonObject { put("soul", 8); put("user", 4) }, payload["expectedVersions"])
		}
		assertEquals(ProfileTextDraft(), identityTextDraft(latest.soul, latest.user, latest))
		val chosen = identityReviewContent(IdentityDocument("My draft", "Old user text"), latest, setOf("soul"), true)
		assertEquals("My draft", chosen.soul)
		assertEquals("Server user", chosen.user)
		assertEquals(buildJsonObject { put("soul", 8) }, identityEditPayload(chosen, latest)["expectedVersions"])
		assertEquals(latest, identityReviewContent(IdentityDocument("My draft", "Old user text"), latest, setOf("soul"), false))
	}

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
