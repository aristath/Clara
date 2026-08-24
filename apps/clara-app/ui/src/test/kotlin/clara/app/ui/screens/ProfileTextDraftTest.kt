package clara.app.ui.screens

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Test

class ProfileTextDraftTest {
	@Test
	fun storedDraftRoundTripsOnlyNonSecretText() {
		val draft = ProfileTextDraft(label = "User-1", soul = "Clara", user = null)
		assertEquals(draft, parseStoredProfileTextDraft(storedProfileTextDraft(draft)))
	}

	@Test
	fun sensitivePinDraftRoundTripsBothInputs() {
		val draft = ProfilePinDraft(pin = "1234", confirmation = "1243")
		assertEquals(draft, parseStoredProfilePinDraft(storedProfilePinDraft(draft)))
	}

	@Test
	fun malformedDraftIsIgnored() {
		assertNull(parseStoredProfileTextDraft("not-json"))
		assertNull(parseStoredProfilePinDraft("not-json"))
	}
}
