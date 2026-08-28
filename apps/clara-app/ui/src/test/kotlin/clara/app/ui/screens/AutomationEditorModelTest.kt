package clara.app.ui.screens

import clara.app.system.automation.AutomationActionKind
import clara.app.system.automation.AutomationAuthority
import clara.app.system.automation.AutomationScope
import clara.app.system.automation.AutomationTriggerKind
import clara.app.system.automation.parseAutomationRule
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNotNull
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import java.time.ZoneId
import java.time.ZonedDateTime

class AutomationEditorModelTest {
	private val now = ZonedDateTime.of(2026, 8, 28, 14, 35, 0, 0, ZoneId.of("Europe/Athens"))

	@Test
	fun `new editor creates a local zoned time rule and survives persistence`() {
		val editor =
			newAutomationEditor(now).copy(
				name = "Afternoon check",
				action = notifyAction(),
			)
		val at = editor.trigger["at"]?.jsonObject ?: error("missing time")
		assertEquals(2026, at["year"]?.jsonPrimitive?.content?.toInt())
		assertEquals(14, at["hour"]?.jsonPrimitive?.content?.toInt())
		assertEquals("Europe/Athens", at["timeZone"]?.jsonPrimitive?.content)
		assertEquals(editor, decodeAutomationEditor(editor.encode()))
		assertTrue(editor.toRuleDraft().isSuccess)
	}

	@Test
	fun `stored phone actions round trip through editable camel case requests`() {
		val rule =
			parseAutomationRule(
				json(
					"""{"id":"10000000-0000-4000-8000-000000000001","name":"Quiet","enabled":true,"scope":"device","trigger":{"kind":"charging","state":"connected"},"action":{"kind":"phone_command","commandKind":"volume_adjust","payload":{"stream":"media","action":"set","level_percent":35}},"authority":"confirmation","cooldown_ms":0,"retention_days":90,"created_by":"user:user-1","created_at":1,"updated_at":2,"revision":3,"archived_at":null,"last_fired_at":null}""",
				),
			) ?: error("missing rule")

		val editor = automationEditorFromRule(rule)
		val request = editor.action["request"]?.jsonObject ?: error("missing request")
		assertEquals(35, request["levelPercent"]?.jsonPrimitive?.content?.toInt())
		assertNull(request["level_percent"])
		val draft = editor.toRuleDraft().getOrThrow()
		assertEquals("volume_adjust", draft.action.value["commandKind"]?.jsonPrimitive?.content)
		assertEquals(35, draft.action.mutationValue()["request"]?.jsonObject?.get("levelPercent")?.jsonPrimitive?.content?.toInt())
	}

	@Test
	fun `authority changes constrain actions without weakening phone scope`() {
		val phone = newAutomationEditor(now).withAction(AutomationActionKind.PHONE_COMMAND)
		assertEquals(AutomationScope.DEVICE, phone.scope)
		val observed = phone.withAuthority(AutomationAuthority.OBSERVATION)
		assertEquals(AutomationActionKind.RECORD, observed.actionKind)
		assertEquals(AutomationScope.DEVICE, observed.scope)
		assertEquals(listOf(AutomationActionKind.NOTIFY, AutomationActionKind.ASK_CLARA), actionKindsForAuthority(AutomationAuthority.RECOMMENDATION))
	}

	@Test
	fun `all trigger kinds produce editable contracts and phone triggers force device scope`() {
		for (kind in AutomationTriggerKind.entries) {
			val editor = newAutomationEditor(now).withTrigger(kind, now)
			assertEquals(kind.wireValue, editor.trigger["kind"]?.jsonPrimitive?.content)
			val phoneKind =
				kind in
					setOf(
						AutomationTriggerKind.NOTIFICATION,
						AutomationTriggerKind.LOCATION,
						AutomationTriggerKind.ACTIVITY,
						AutomationTriggerKind.CHARGING,
						AutomationTriggerKind.CONNECTIVITY,
						AutomationTriggerKind.HEALTH,
					)
			assertEquals(phoneKind, editor.needsPhone)
			if (phoneKind) assertEquals(AutomationScope.DEVICE, editor.scope)
		}
	}

	@Test
	fun `validation explains incomplete triggers actions and bounds before queueing`() {
		val base = newAutomationEditor(now).copy(name = "Rule", action = notifyAction())
		assertTrue(base.withTrigger(AutomationTriggerKind.LOCATION).toRuleDraft().exceptionOrNull()?.message?.contains("saved place") == true)
		assertTrue(base.withTrigger(AutomationTriggerKind.HEALTH).toRuleDraft().exceptionOrNull()?.message?.contains("health record") == true)
		assertTrue(base.withTrigger(AutomationTriggerKind.CLARA).toRuleDraft().exceptionOrNull()?.message?.contains("Clara event") == true)
		assertTrue(base.copy(action = defaultAutomationAction(AutomationActionKind.NOTIFY)).toRuleDraft().isFailure)
		assertTrue(base.copy(cooldownMs = 2_592_000_001).toRuleDraft().isFailure)
		assertTrue(base.copy(retentionDays = 0).toRuleDraft().isFailure)
	}

	@Test
	fun `event timing is legal only for due and starting variants`() {
		val base = newAutomationEditor(now).copy(name = "Rule", action = notifyAction())
		val calendar =
			base.withTrigger(AutomationTriggerKind.CALENDAR).copy(
				trigger =
					buildJsonObject {
						put("kind", "calendar")
						put("event", "updated")
						put("minutesBefore", 10)
					},
			)
		assertTrue(calendar.toRuleDraft().isFailure)
		assertTrue(calendar.copy(trigger = calendar.trigger.withValue("minutesBefore", null)).toRuleDraft().isSuccess)
	}

	@Test
	fun `every supported phone command remains selectable`() {
		assertEquals(22, PHONE_COMMAND_KINDS.distinct().size)
		for (kind in PHONE_COMMAND_KINDS) {
			val editor = newAutomationEditor(now).withAction(AutomationActionKind.PHONE_COMMAND).withPhoneCommand(kind)
			assertEquals(kind, editor.action["request"]?.jsonObject?.get("kind")?.jsonPrimitive?.content)
			assertEquals(AutomationScope.DEVICE, editor.scope)
		}
		val executable = newAutomationEditor(now).withAction(AutomationActionKind.PHONE_COMMAND).withPhoneCommand("flashlight_set").copy(name = "Light")
		assertTrue(executable.toRuleDraft().isSuccess)
	}

	@Test
	fun `alarms and timers always remain confirmation gated`() {
		for (kind in listOf("alarm_set", "timer_start")) {
			val clock =
				newAutomationEditor(now)
					.withAuthority(AutomationAuthority.EXECUTION)
					.withAction(AutomationActionKind.PHONE_COMMAND)
					.withPhoneCommand(kind)
			assertEquals(AutomationAuthority.CONFIRMATION, clock.authority)
			assertEquals(kind, clock.action["request"]?.jsonObject?.get("kind")?.jsonPrimitive?.content)

			val unattended = clock.withAuthority(AutomationAuthority.EXECUTION)
			assertEquals(AutomationAuthority.EXECUTION, unattended.authority)
			assertFalse(unattended.action["request"]?.jsonObject?.get("kind")?.jsonPrimitive?.content in listOf("alarm_set", "timer_start"))
		}
	}

	@Test
	fun `summaries expose the rule as a compact natural language statement`() {
		val rule =
			parseAutomationRule(
				json(
					"""{"id":"10000000-0000-4000-8000-000000000001","name":"Quiet","enabled":true,"scope":"device","trigger":{"kind":"charging","state":"connected"},"action":{"kind":"notify","title":"Ready","body":"Done"},"authority":"confirmation","cooldown_ms":0,"retention_days":90,"created_by":"user:user-1","created_at":1,"updated_at":2,"revision":3,"archived_at":null,"last_fired_at":null}""",
				),
			) ?: error("missing rule")
		assertEquals("When charging is connected, notify me", automationRuleSummary(rule))
		assertEquals("Ask before acting", authorityLabel(rule.authority))
		assertTrue(authorityExplanation(rule.authority).contains("explicit approval"))
	}

	@Test
	fun `corrupt editor drafts are discarded`() {
		assertNull(decodeAutomationEditor(null))
		assertNull(decodeAutomationEditor("{"))
		assertNull(decodeAutomationEditor("{}"))
		assertNotNull(decodeAutomationEditor(newAutomationEditor(now).encode()))
	}

	private fun notifyAction(): JsonObject =
		buildJsonObject { put("kind", "notify"); put("title", "Ready"); put("body", "Done") }

	private fun json(value: String): JsonObject = Json.parseToJsonElement(value).jsonObject
}
