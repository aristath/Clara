package clara.app.system.files

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertThrows
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class PhoneFolderAccessTest {
	@Test
	fun `document names accept one bounded provider segment`() {
		assertEquals("Meeting notes.md", safePhoneDocumentName("  Meeting notes.md  "))
		assertThrows(IllegalArgumentException::class.java) { safePhoneDocumentName("") }
		assertThrows(IllegalArgumentException::class.java) { safePhoneDocumentName("..") }
		assertThrows(IllegalArgumentException::class.java) { safePhoneDocumentName("folder/file.txt") }
		assertThrows(IllegalArgumentException::class.java) { safePhoneDocumentName("folder\\file.txt") }
		assertThrows(IllegalArgumentException::class.java) { safePhoneDocumentName("secret\u0000.txt") }
		assertThrows(IllegalArgumentException::class.java) { safePhoneDocumentName("x".repeat(161)) }
	}

	@Test
	fun `text classification follows provider MIME and known text extensions`() {
		assertTrue(phoneDocumentIsTextLike("README", "text/plain"))
		assertTrue(phoneDocumentIsTextLike("settings.json", "application/octet-stream"))
		assertTrue(phoneDocumentIsTextLike("config", "application/x-yaml"))
		assertFalse(phoneDocumentIsTextLike("photo.png", "image/png"))
		assertFalse(phoneDocumentIsTextLike("archive.zip", "application/zip"))
	}

	@Test
	fun `folder errors remain actionable and do not leak provider exceptions`() {
		assertEquals(
			"Android no longer grants access. Choose the folder again.",
			phoneFolderErrorMessage(PhoneFolderException("folder_permission_lost"), "fallback"),
		)
		assertEquals(
			"The file could not be saved; Clara restored its previous contents where possible.",
			phoneFolderErrorMessage(PhoneFolderException("document_write_failed", SecurityException("provider secret")), "fallback"),
		)
		assertEquals("fallback", phoneFolderErrorMessage(IllegalArgumentException("provider secret"), "fallback"))
	}
}
