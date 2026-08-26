package clara.app.ui.assistant

import android.text.InputType
import android.view.View
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class AssistContextExtractorTest {
	@Test
	fun `collects only visible non-secret text and deduplicates labels`() {
		val root =
			Node(
				children =
					listOf(
						Node(text = "  Page   title  "),
						Node(contentDescription = "Open menu"),
						Node(text = "Page title"),
						Node(text = "hidden", visibility = View.INVISIBLE),
						Node(text = "transparent", alpha = 0f),
						Node(text = "secret", passwordLike = true),
						Node(text = "blocked", assistBlocked = true, children = listOf(Node(text = "blocked child"))),
					),
			)

		assertEquals("Page title\nOpen menu", AssistContextExtractor.collectVisibleText(listOf(root)))
	}

	@Test
	fun `recognizes Android text and numeric password variations`() {
		assertTrue(isPasswordInput(InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD))
		assertTrue(isPasswordInput(InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD))
		assertTrue(isPasswordInput(InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_WEB_PASSWORD))
		assertTrue(isPasswordInput(InputType.TYPE_CLASS_NUMBER or InputType.TYPE_NUMBER_VARIATION_PASSWORD))
		assertFalse(isPasswordInput(InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_EMAIL_ADDRESS))
		assertFalse(isPasswordInput(InputType.TYPE_CLASS_NUMBER or InputType.TYPE_NUMBER_VARIATION_NORMAL))
	}

	@Test
	fun `merges app-provided structured and clip content without duplicates`() {
		assertEquals(
			"Visible text\n{\"name\":\"Article\"}\nSelected paragraph",
			AssistContextExtractor.mergeContextText(
				"Visible text",
				"{\"name\":\"Article\"}",
				listOf("Visible text", "Selected paragraph"),
			),
		)
	}

	@Test
	fun `bounds metadata and removes control characters`() {
		assertEquals("Browseralert(1)", cleanMetadata("  Browser\nalert(1)  ", 160))
		assertEquals("https://example", cleanMetadata("https://example\u0000.test", 15))
		assertEquals("abc", cleanMetadata("abcdef", 3))
		assertEquals(null, cleanMetadata("\n\t", 20))
	}

	@Test
	fun `bounds adversarial assist trees before traversing every child`() {
		val root = Node(children = (0 until 1_500).map { index -> Node(text = "Item $index") })

		val lines = AssistContextExtractor.collectVisibleText(listOf(root)).lines()

		assertEquals(999, lines.size)
		assertEquals("Item 0", lines.first())
		assertEquals("Item 998", lines.last())
	}

	private data class Node(
		override val text: CharSequence? = null,
		override val contentDescription: CharSequence? = null,
		override val hint: CharSequence? = null,
		override val visibility: Int = View.VISIBLE,
		override val alpha: Float = 1f,
		override val assistBlocked: Boolean = false,
		override val passwordLike: Boolean = false,
		override val children: List<AssistNode> = emptyList(),
	) : AssistNode
}
