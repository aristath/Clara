package clara.app.ui.components

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class ChatMarkdownLinkTest {
	@Test
	fun `accepts explicit web links and preserves a reviewable address`() {
		val secure = checkNotNull(parseChatWebLink("https://example.com/a%20path?q=one#result"))
		assertEquals("https://example.com/a%20path?q=one#result", secure.uri)
		assertEquals("example.com", secure.host)
		assertTrue(secure.encrypted)

		val cleartext = checkNotNull(parseChatWebLink("HTTP://example.com:8080/path"))
		assertEquals("example.com", cleartext.host)
		assertFalse(cleartext.encrypted)
	}

	@Test
	fun `rejects links that can invoke local or ambiguous capabilities`() {
		for (
			value in
				listOf(
					"intent://scan/#Intent;scheme=zxing;end",
					"javascript:alert(1)",
					"file:///data/data/clara.app/private",
					"content://contacts/people/1",
					"clara-pipe://v3/pairing",
					"mailto:person@example.com",
					"tel:+30123456789",
					"//example.com/path",
					"relative/path",
					"https://user@example.com/path",
					"https://example.com:65536/path",
					"https://example.com/path ",
					"https://example.com/path\nnext",
				)
		) {
			assertNull(parseChatWebLink(value), value)
		}
	}

	@Test
	fun `bounds hostile link input`() {
		assertNull(parseChatWebLink("https://example.com/${"a".repeat(4_100)}"))
	}
}
