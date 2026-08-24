package clara.app.ui.screens

import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class SkillsModelTest {
	@Test
	fun `parser preserves overlay and disabled state`() {
		val records =
			parseSkills(
				buildJsonArray { add(buildJsonObject {
					put("id", "research"); put("name", "Research"); put("description", "Find reliable sources")
					put("content", "# Research\n\nUse primary sources."); put("source", "overlay")
					put("disabled", true); put("hasCore", true); put("hasOverlay", true)
				}) },
			)

		assertEquals(1, records.size)
		assertTrue(records.single().disabled)
		assertTrue(records.single().hasCore)
		assertTrue(records.single().hasOverlay)
	}

	@Test
	fun `draft validates normalizes and emits the Core payload`() {
		assertEquals("A skill ID is required", SkillDraft(name = "Research", content = "Use sources").validationError(true))
		assertEquals("Enabled skills need instructions", SkillDraft(id = "Research Skill", name = "Research").validationError(true))
		val draft = SkillDraft(" Research Skill ", " Research ", "Find   sources", "Line 1\r\nLine 2")

		assertNull(draft.validationError(true))
		val payload = draft.payload(true)
		assertEquals("research-skill", payload["id"]?.toString()?.trim('"'))
		assertEquals("Find sources", payload["description"]?.toString()?.trim('"'))
		assertEquals("Line 1\\nLine 2", payload["content"]?.toString()?.trim('"'))
	}

	@Test
	fun `search covers id name and description`() {
		val records = listOf(SkillRecord("research", "Research", "Find sources", "body", "core", false, true, false))
		assertEquals(records, records.filteredSkills("source"))
		assertEquals(records, records.filteredSkills("research"))
	}
}
