package clara.app.ui.model

import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class JsonModelsTest {
	@Test
	fun `boolean fields accept Core sqlite zero and one encoding`() {
		assertTrue(buildJsonObject { put("done", 1) }.bool("done") == true)
		assertFalse(buildJsonObject { put("done", 0) }.bool("done") == true)
		assertTrue(buildJsonObject { put("done", true) }.bool("done") == true)
	}
}
