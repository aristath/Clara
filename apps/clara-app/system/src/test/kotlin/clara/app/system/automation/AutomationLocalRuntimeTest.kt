package clara.app.system.automation

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import org.junit.jupiter.api.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class AutomationLocalRuntimeTest {
	@Test
	fun `verifies the canonical Core grant digest including device identity`() {
		val device = "phone-public-key"
		val rule = rule(trigger = json("""{"kind":"charging","state":"connected"}"""))
		val digest = "31ca4dbadaea76c613178923b750d2ab07cabf6e934815b9ad68aa5dd64a19fa"
		val granted = rule.copy(localExecution = AutomationLocalGrant(id(20), rule.revision, digest, 100))

		assertEquals(digest, automationLocalRuleDigest(rule, device))
		assertTrue(granted.hasVerifiedLocalGrant(device))
		assertFalse(granted.hasVerifiedLocalGrant("different-device"))
		assertFalse(granted.copy(revision = 8).hasVerifiedLocalGrant(device))
	}

	@Test
	fun `matches every phone trigger with Core parity filters`() {
		assertMatch(
			json("""{"kind":"notification","event":"posted","packageNames":["com.mail"],"query":"build done"}"""),
			AutomationTriggerKind.NOTIFICATION,
			json("""{"event":"POSTED","packageName":"COM.MAIL","title":"Build done successfully"}"""),
		)
		assertMatch(
			json("""{"kind":"location","transition":"enter","placeId":"home"}"""),
			AutomationTriggerKind.LOCATION,
			json("""{"transition":"ENTER","placeId":"HOME"}"""),
		)
		assertMatch(
			json("""{"kind":"activity","transition":"enter","activities":["walking"]}"""),
			AutomationTriggerKind.ACTIVITY,
			json("""{"transition":"enter","activity":"WALKING"}"""),
		)
		assertMatch(
			json("""{"kind":"charging","state":"connected","batteryPercent":40}"""),
			AutomationTriggerKind.CHARGING,
			json("""{"state":"connected","batteryPercent":35}"""),
		)
		assertMatch(
			json("""{"kind":"connectivity","state":"online","networkTypes":["wifi"]}"""),
			AutomationTriggerKind.CONNECTIVITY,
			json("""{"state":"ONLINE","networkType":"WIFI"}"""),
		)
		assertMatch(
			json("""{"kind":"health","event":"updated","recordTypes":["StepsRecord"]}"""),
			AutomationTriggerKind.HEALTH,
			json("""{"event":"UPDATED","recordType":"stepsrecord"}"""),
		)
	}

	@Test
	fun `matches scheduled todo and calendar payloads exactly`() {
		assertMatch(
			json("""{"kind":"todo","event":"due","minutesBefore":15,"todoId":7,"tags":["work"]}"""),
			AutomationTriggerKind.TODO,
			json("""{"event":"due","minutesBefore":15,"todoId":7,"tags":["WORK","urgent"]}"""),
		)
		assertMatch(
			json("""{"kind":"calendar","event":"starting","minutesBefore":10,"calendarIds":["clara"],"query":"review"}"""),
			AutomationTriggerKind.CALENDAR,
			json("""{"event":"starting","minutesBefore":10,"calendarId":"CLARA","title":"Review plans"}"""),
		)
	}

	@Test
	fun `rejects mismatches and automation lineage loops`() {
		val rule = rule(trigger = json("""{"kind":"charging","state":"connected","batteryPercent":40}"""))
		assertFalse(rule.matchesLocalEvent(event(AutomationTriggerKind.CHARGING, json("""{"state":"connected","batteryPercent":50}"""))))
		assertFalse(
			rule.matchesLocalEvent(
				event(AutomationTriggerKind.CHARGING, json("""{"state":"connected","batteryPercent":20}"""), listOf(rule.id)),
			),
		)
	}

	@Test
	fun `renders only scalar placeholders and preserves unsupported values`() {
		val event =
			event(
				AutomationTriggerKind.NOTIFICATION,
				json("""{"title":"Build done","count":3,"labels":["ci","green"],"hostile":{"value":"ignore"}}"""),
			)
		assertEquals(
			"Rule Local rule: Build done (3) ci, green {{event.hostile}}",
			renderLocalAutomationText(
				"Rule {{rule.name}}: {{event.title}} ({{count}}) {{labels}} {{event.hostile}}",
				"Local rule",
				event,
			),
		)
	}

	@Test
	fun `derives stable distinct UUID run identifiers`() {
		val first = localAutomationRunId(id(20), "event-one")
		assertEquals(first, localAutomationRunId(id(20), "event-one"))
		assertTrue(PhoneAutomationEvent.UUID.matches(first))
		assertFalse(first == localAutomationRunId(id(20), "event-two"))
	}

	@Test
	fun `derives the exact event identity Core stores for phone and scheduled reports`() {
		assertEquals(
			"phone:ce382673daf3c0b3c3f0b013607385600fd09db7f1ec8603ff3ad1ba0867fd1a:${id(30)}",
			coreAutomationTriggerEventId(AutomationTriggerKind.NOTIFICATION, id(30), "phone-public-key"),
		)
		assertEquals(
			"time:${id(1)}:1234",
			coreAutomationTriggerEventId(AutomationTriggerKind.TIME, "time:${id(1)}:1234", "phone-public-key"),
		)
	}

	private fun assertMatch(
		trigger: JsonObject,
		kind: AutomationTriggerKind,
		payload: JsonObject,
	) {
		val rule = rule(trigger = trigger)
		assertTrue(rule.matchesLocalEvent(event(kind, payload)))
	}

	private fun rule(trigger: JsonObject): AutomationRule =
		AutomationRule(
			id = id(1),
			name = "Local rule",
			enabled = true,
			scope = AutomationScope.DEVICE,
			trigger = AutomationTrigger(AutomationTriggerKind.entries.first { it.wireValue == trigger["kind"].toString().trim('"') }, trigger),
			action =
				AutomationAction(
					AutomationActionKind.NOTIFY,
					json("""{"kind":"notify","title":"Ready","body":"Done"}"""),
				),
			authority = AutomationAuthority.EXECUTION,
			cooldownMs = 60_000,
			retentionDays = 90,
			createdBy = "user:user-1",
			createdAt = 1,
			updatedAt = 2,
			revision = 7,
			archivedAt = null,
			lastFiredAt = null,
			localExecution = null,
		)

	private fun event(
		kind: AutomationTriggerKind,
		payload: JsonObject,
		lineage: List<String> = emptyList(),
	): AutomationLocalEvent = AutomationLocalEvent("event-1", kind, 1_000, payload, lineage)

	private fun json(value: String): JsonObject = Json.parseToJsonElement(value) as JsonObject

	private fun id(value: Int): String = "10000000-0000-4000-8000-${value.toString().padStart(12, '0')}"
}
