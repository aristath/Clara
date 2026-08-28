package clara.app.system.automation

import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertThrows
import org.junit.jupiter.api.Test

class PhoneAutomationEventsTest {
	@Test
	fun `wire payload contains only the untrusted observation contract`() {
		val event = validEvent()
		val payload = event.wirePayload()

		assertEquals(
			setOf("id", "kind", "occurred_at", "observed_at", "payload", "lineage_rule_ids", "retention_days"),
			payload.keys,
		)
		assertEquals("notification", payload["kind"]?.jsonPrimitive?.content)
		assertEquals(RULE_ID, payload["lineage_rule_ids"]?.jsonArray?.single()?.jsonPrimitive?.content)
	}

	@Test
	fun `invalid identity time lineage and retention are rejected locally`() {
		assertThrows(IllegalArgumentException::class.java) { validEvent(id = "not-a-uuid") }
		assertThrows(IllegalArgumentException::class.java) { validEvent(observedAt = 999) }
		assertThrows(IllegalArgumentException::class.java) { validEvent(retentionDays = 0) }
		assertThrows(IllegalArgumentException::class.java) { validEvent(lineage = listOf(RULE_ID, RULE_ID)) }
		assertThrows(IllegalArgumentException::class.java) { validEvent(lineage = List(9) { "$it${RULE_ID.drop(1)}" }) }
	}

	@Test
	fun `oversized payload is rejected before it reaches encrypted storage`() {
		assertThrows(IllegalArgumentException::class.java) {
			validEvent(text = "x".repeat(PhoneAutomationEvent.MAX_EVENT_BYTES))
		}
	}

	private fun validEvent(
		id: String = EVENT_ID,
		observedAt: Long = 1_001,
		retentionDays: Int = 30,
		lineage: List<String> = listOf(RULE_ID),
		text: String = "hello",
	): PhoneAutomationEvent =
		PhoneAutomationEvent(
			id = id,
			kind = PhoneAutomationEventKind.NOTIFICATION,
			occurredAt = 1_000,
			observedAt = observedAt,
			payload = buildJsonObject {
				put("event", "posted")
				put("text", text)
			},
			lineageRuleIds = lineage,
			retentionDays = retentionDays,
		)

	private companion object {
		const val EVENT_ID = "71000000-0000-4000-8000-000000000001"
		const val RULE_ID = "81000000-0000-4000-8000-000000000001"
	}
}
