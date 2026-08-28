package clara.app.ui.screens

import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class MeetingTitleDraftTest {
	@Test
	fun clearsOnlyWhenThePersistedDraftAndCanonicalRenameStillMatch() {
		assertTrue(shouldClearMeetingTitleDraft("Planning", "Planning", "Planning"))
		assertFalse(shouldClearMeetingTitleDraft("Newer title", "Planning", "Planning"))
		assertFalse(shouldClearMeetingTitleDraft(" Planning ", " Planning ", "Planning"))
		assertFalse(shouldClearMeetingTitleDraft(null, "Planning", "Planning"))
	}
}
