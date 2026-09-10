package clara.app.system.device

import android.app.NotificationManager
import android.hardware.camera2.CameraCharacteristics
import android.media.AudioManager
import android.media.session.PlaybackState
import clara.app.system.accessibility.AccessibilityAction
import clara.app.system.accessibility.AccessibilityRisk
import clara.app.system.accessibility.AccessibilityStep
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

class PhoneDeviceCommandsTest {
	@Test
	fun `automatic contact delivery is reset only before execution`() {
		assertTrue(shouldResetAutomaticContactDelivery("contact_create", "awaiting"))
		assertTrue(!shouldResetAutomaticContactDelivery("contact_create", "processing"))
		assertTrue(!shouldResetAutomaticContactDelivery("contact_create", "reported"))
		assertTrue(!shouldResetAutomaticContactDelivery("message_compose", "awaiting"))
	}

	@Test
	fun `contact mutations must remain inside the current synchronized fields`() {
		assertTrue(contactFieldsAllowed(setOf("phones", "notes"), setOf("phone_numbers", "notes")))
		assertTrue(!contactFieldsAllowed(setOf("phones", "notes"), setOf("phone_numbers")))
		assertTrue(!contactFieldsAllowed(setOf("unknown"), setOf("phone_numbers")))
	}

	@Test
	fun `current location obeys Android foreground and notification boundaries`() {
		assertEquals(
			PhoneLocationCommandRoute.FOREGROUND,
			phoneLocationCommandRoute(backgroundLocationGranted = false, appVisible = true, canNotify = true),
		)
		assertEquals(
			PhoneLocationCommandRoute.BACKGROUND,
			phoneLocationCommandRoute(backgroundLocationGranted = true, appVisible = false, canNotify = true),
		)
		assertEquals(
			PhoneLocationCommandRoute.NOTIFY,
			phoneLocationCommandRoute(backgroundLocationGranted = false, appVisible = false, canNotify = true),
		)
		assertEquals(
			PhoneLocationCommandRoute.WAIT_FOR_APP,
			phoneLocationCommandRoute(backgroundLocationGranted = false, appVisible = false, canNotify = false),
		)
	}

	@Test
	fun `parses and orders the complete supported command payloads`() {
		val commands =
			parsePhoneDeviceCommands(
				listOf(
					"""{"id":"41a43152-d07a-4e1b-b30f-4e378535a12e","kind":"call_prepare","phone_number":"+30 690 000 0000","requested_by":"user:user-1:assistant","confirmation_policy":"always","created_at":20,"expires_at":200}""",
					"""{"id":"38a6bfa7-bd6c-4d44-9e96-94151e9b2e72","kind":"message_compose","recipient":"+30 690 000 0000","body":"Dinner at eight?","created_at":10,"expires_at":100}""",
				),
			)

		assertEquals(listOf("message_compose", "call_prepare"), commands.map(PhoneDeviceCommand::kind))
		assertEquals("Dinner at eight?", commands.first().body)
		assertEquals("+30 690 000 0000", commands.last().phoneNumber)
		assertEquals("clara", commands.first().requestedBy)
		assertEquals("user:user-1:assistant", commands.last().requestedBy)
		assertTrue(commands.all { it.confirmationPolicy == "always" })
	}

	@Test
	fun `parses direct placement only with biometric confirmation and keeps legacy calls as preparation`() {
		val commands =
			parsePhoneDeviceCommands(
				listOf(
					"""{"id":"41a43152-d07a-4e1b-b30f-4e378535a12e","kind":"call_prepare","phone_number":"+306900000000","confirmation_policy":"always","expires_at":100}""",
					"""{"id":"38a6bfa7-bd6c-4d44-9e96-94151e9b2e72","kind":"call_place","phone_number":"+306900000000","confirmation_policy":"biometric","expires_at":100}""",
				),
			)

		val byId = commands.associateBy(PhoneDeviceCommand::id)
		assertEquals("call_prepare", byId.getValue("41a43152-d07a-4e1b-b30f-4e378535a12e").kind)
		assertEquals("always", byId.getValue("41a43152-d07a-4e1b-b30f-4e378535a12e").confirmationPolicy)
		assertEquals("call_place", byId.getValue("38a6bfa7-bd6c-4d44-9e96-94151e9b2e72").kind)
		assertEquals("biometric", byId.getValue("38a6bfa7-bd6c-4d44-9e96-94151e9b2e72").confirmationPolicy)
		assertTrue(
			parsePhoneDeviceCommands(
				listOf(
					"""{"id":"41a43152-d07a-4e1b-b30f-4e378535a12e","kind":"call_place","phone_number":"+306900000000","confirmation_policy":"always","expires_at":100}""",
					"""{"id":"38a6bfa7-bd6c-4d44-9e96-94151e9b2e72","kind":"call_prepare","phone_number":"+306900000000","confirmation_policy":"biometric","expires_at":100}""",
				),
			).isEmpty(),
		)
	}

	@Test
	fun `parses complete bounded contact drafts without provider references`() {
		val fingerprint = "a".repeat(64)
		val commands =
			parsePhoneDeviceCommands(
				listOf(
					"""{"id":"82bd357a-4db0-4269-b30f-ab455cba32c1","kind":"contact_create","display_name":"Ada Lovelace","phones":[{"value":"+44 20 1234","label":"mobile"}],"emails":[{"value":"ada@example.com","label":"work"}],"organization":"Analytical Engines","job_title":"Programmer","notes":"Introduced by Charles","birthday":"--12-10","relationships":[{"name":"Charles Babbage","label":"colleague"}],"confirmation_policy":"preauthorized","created_at":30,"expires_at":300}""",
					"""{"id":"0edb6db4-b2ba-4be5-85ec-e35167147210","kind":"contact_edit","contact_id":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa","expected_provider_fingerprint":"$fingerprint","emails":[{"value":"ada@lovelace.example"}],"confirmation_policy":"preauthorized","created_at":40,"expires_at":400}""",
					"""{"id":"1edb6db4-b2ba-4be5-85ec-e35167147210","kind":"contact_edit","contact_id":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa","expected_provider_fingerprint":"$fingerprint","phones":[],"emails":[],"relationships":[],"confirmation_policy":"preauthorized","created_at":50,"expires_at":500}""",
					"""{"id":"2edb6db4-b2ba-4be5-85ec-e35167147210","kind":"contact_edit","contact_id":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa","expected_provider_fingerprint":"$fingerprint","organization":null,"job_title":null,"notes":null,"birthday":null,"confirmation_policy":"preauthorized","created_at":60,"expires_at":600}""",
					"""{"id":"3edb6db4-b2ba-4be5-85ec-e35167147210","kind":"contact_delete","contact_id":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa","expected_provider_fingerprint":"$fingerprint","confirmation_policy":"preauthorized","created_at":70,"expires_at":700}""",
				),
			)

		assertEquals(listOf("contact_create", "contact_edit", "contact_edit", "contact_edit", "contact_delete"), commands.map(PhoneDeviceCommand::kind))
		assertEquals("Ada Lovelace", commands.first().contactDraft?.displayName)
		assertEquals("+44 20 1234", commands.first().contactDraft?.phones?.single()?.value)
		assertEquals("--12-10", commands.first().contactDraft?.birthday)
		assertEquals("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", commands[1].contactId)
		assertEquals("ada@lovelace.example", commands[1].contactDraft?.emails?.single()?.value)
		assertEquals(setOf("phones", "emails", "relationships"), commands[2].contactDraft?.suppliedFields)
		assertEquals(setOf("organization", "job_title", "notes", "birthday"), commands[3].contactDraft?.suppliedFields)
		assertEquals(null, commands[3].contactDraft?.organization)
		assertEquals("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", commands.last().contactId)
		assertEquals(fingerprint, commands.last().expectedProviderFingerprint)
	}

	@Test
	fun `drops contact mutations without an exact provider fingerprint`() {
		val commands = parsePhoneDeviceCommands(
			listOf(
				"""{"id":"0edb6db4-b2ba-4be5-85ec-e35167147210","kind":"contact_edit","contact_id":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa","display_name":"Ada","confirmation_policy":"preauthorized","expires_at":400}""",
				"""{"id":"3edb6db4-b2ba-4be5-85ec-e35167147210","kind":"contact_delete","contact_id":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa","expected_provider_fingerprint":"short","confirmation_policy":"preauthorized","expires_at":700}""",
			),
		)
		assertTrue(commands.isEmpty())
	}

	@Test
	fun `drops malformed ids kinds schemes and oversized data`() {
		val rows =
			listOf(
				"""{"id":"not-a-uuid","kind":"call_prepare","phone_number":"123","expires_at":100}""",
				"""{"id":"41a43152-d07a-4e1b-b30f-4e378535a12e","kind":"unknown","phone_number":"123","expires_at":100}""",
				"""{"id":"41a43152-d07a-4e1b-b30f-4e378535a12e","kind":"call_prepare","phone_number":"tel:+306900000000","expires_at":100}""",
				"""{"id":"38a6bfa7-bd6c-4d44-9e96-94151e9b2e72","kind":"message_compose","recipient":"https://evil.test","body":"hello","expires_at":100}""",
				"""{"id":"40358011-c901-4a42-bdca-b9173f868415","kind":"message_compose","expires_at":100}""",
				"""{"id":"358d809c-05e0-4e72-9ec8-479dcc90de5d","kind":"message_compose","body":"${"x".repeat(4_001)}","expires_at":100}""",
				"""{"id":"41a43152-d07a-4e1b-b30f-4e378535a12e","kind":"call_prepare","phone_number":"123","confirmation_policy":"silent","expires_at":100}""",
				"""{"id":"41a43152-d07a-4e1b-b30f-4e378535a12e","kind":"call_prepare","phone_number":"123","requested_by":42,"expires_at":100}""",
				"""{"id":"82bd357a-4db0-4269-b30f-ab455cba32c1","kind":"contact_create","expires_at":100}""",
				"""{"id":"82bd357a-4db0-4269-b30f-ab455cba32c1","kind":"contact_create","emails":[{"value":"not an email"}],"expires_at":100}""",
				"""{"id":"82bd357a-4db0-4269-b30f-ab455cba32c1","kind":"contact_create","birthday":"2025-02-29","expires_at":100}""",
				"""{"id":"0edb6db4-b2ba-4be5-85ec-e35167147210","kind":"contact_edit","contact_id":"content://contacts/1","display_name":"Ada","expires_at":100}""",
				"""{"id":"0edb6db4-b2ba-4be5-85ec-e35167147211","kind":"contact_create","display_name":"Legacy draft","confirmation_policy":"always","expires_at":100}""",
			)

		assertTrue(parsePhoneDeviceCommands(rows).isEmpty())
	}

	@Test
	fun `parses bounded preauthorized location and confirmed navigation commands`() {
		val commands =
			parsePhoneDeviceCommands(
				listOf(
					"""{"id":"41a43152-d07a-4e1b-b30f-4e378535a12e","kind":"location_current","precision":"precise","confirmation_policy":"preauthorized","created_at":10,"expires_at":100}""",
					"""{"id":"38a6bfa7-bd6c-4d44-9e96-94151e9b2e72","kind":"navigation_prepare","latitude":37.9838,"longitude":23.7275,"label":"Athens centre","mode":"navigate","confirmation_policy":"always","created_at":20,"expires_at":200}""",
				),
			)

		assertEquals(listOf("location_current", "navigation_prepare"), commands.map(PhoneDeviceCommand::kind))
		assertEquals(clara.app.system.context.PhoneLocationPrecision.PRECISE, commands.first().locationPrecision)
		assertEquals("preauthorized", commands.first().confirmationPolicy)
		assertEquals(37.9838, commands.last().navigationLatitude)
		assertEquals(23.7275, commands.last().navigationLongitude)
		assertEquals("Athens centre", commands.last().navigationLabel)
		assertEquals("navigate", commands.last().navigationMode)
	}

	@Test
	fun `rejects location escalation and unsafe or incomplete navigation payloads`() {
		val rows =
			listOf(
				"""{"id":"00000000-0000-4000-8000-000000000001","kind":"location_current","precision":"precise","confirmation_policy":"always","expires_at":100}""",
				"""{"id":"00000000-0000-4000-8000-000000000002","kind":"location_current","precision":"street","confirmation_policy":"preauthorized","expires_at":100}""",
				"""{"id":"00000000-0000-4000-8000-000000000003","kind":"navigation_prepare","query":"https://evil.test","mode":"navigate","expires_at":100}""",
				"""{"id":"00000000-0000-4000-8000-000000000004","kind":"navigation_prepare","query":"geo:37.9,23.7","mode":"show","expires_at":100}""",
				"""{"id":"00000000-0000-4000-8000-000000000005","kind":"navigation_prepare","query":"Athens\nintent://evil","mode":"show","expires_at":100}""",
				"""{"id":"00000000-0000-4000-8000-000000000006","kind":"navigation_prepare","latitude":91,"longitude":23.7,"mode":"show","expires_at":100}""",
				"""{"id":"00000000-0000-4000-8000-000000000007","kind":"navigation_prepare","latitude":37.9,"mode":"show","expires_at":100}""",
				"""{"id":"00000000-0000-4000-8000-000000000008","kind":"navigation_prepare","query":"Athens","mode":"launch","expires_at":100}""",
				"""{"id":"00000000-0000-4000-8000-000000000009","kind":"navigation_prepare","mode":"show","expires_at":100}""",
				"""{"id":"00000000-0000-4000-8000-000000000010","kind":"navigation_prepare","query":"${"x".repeat(501)}","mode":"show","expires_at":100}""",
			)

		assertTrue(parsePhoneDeviceCommands(rows).isEmpty())
	}

	@Test
	fun `parses canonical alarms and timers behind local confirmation`() {
		val commands =
			parsePhoneDeviceCommands(
				listOf(
					"""{"id":"00000000-0000-4000-8000-000000000020","kind":"alarm_set","hour":7,"minutes":5,"message":"Morning medication","days":[2,4,6],"confirmation_policy":"always","created_at":10,"expires_at":100}""",
					"""{"id":"00000000-0000-4000-8000-000000000021","kind":"timer_start","seconds":600,"message":"Pasta","confirmation_policy":"always","created_at":20,"expires_at":200}""",
				),
			)

		assertEquals(listOf("alarm_set", "timer_start"), commands.map(PhoneDeviceCommand::kind))
		assertEquals(7, commands.first().alarmHour)
		assertEquals(5, commands.first().alarmMinutes)
		assertEquals(listOf(2, 4, 6), commands.first().alarmDays)
		assertEquals("Morning medication", commands.first().alarmMessage)
		assertEquals(600, commands.last().timerSeconds)
		assertEquals("Pasta", commands.last().timerMessage)
		assertTrue(commands.all { it.confirmationPolicy == "always" })
	}

	@Test
	fun `rejects malformed clock actions without weakening confirmation`() {
		val rows =
			listOf(
				"""{"id":"00000000-0000-4000-8000-000000000022","kind":"alarm_set","hour":24,"minutes":0,"expires_at":100}""",
				"""{"id":"00000000-0000-4000-8000-000000000023","kind":"alarm_set","hour":7,"minutes":60,"expires_at":100}""",
				"""{"id":"00000000-0000-4000-8000-000000000024","kind":"alarm_set","hour":7,"minutes":0,"days":[2,2],"expires_at":100}""",
				"""{"id":"00000000-0000-4000-8000-000000000025","kind":"alarm_set","hour":7,"minutes":0,"days":[0],"expires_at":100}""",
				"""{"id":"00000000-0000-4000-8000-000000000026","kind":"alarm_set","hour":7,"minutes":0,"confirmation_policy":"preauthorized","expires_at":100}""",
				"""{"id":"00000000-0000-4000-8000-000000000027","kind":"timer_start","seconds":0,"expires_at":100}""",
				"""{"id":"00000000-0000-4000-8000-000000000028","kind":"timer_start","seconds":86401,"expires_at":100}""",
				"""{"id":"00000000-0000-4000-8000-000000000029","kind":"timer_start","seconds":60,"message":"${"x".repeat(201)}","expires_at":100}""",
			)

		assertTrue(parsePhoneDeviceCommands(rows).isEmpty())
	}

	@Test
	fun `parses exact flashlight volume media and Do Not Disturb actions`() {
		val commands =
			parsePhoneDeviceCommands(
				listOf(
					"""{"id":"00000000-0000-4000-8000-000000000041","kind":"flashlight_set","enabled":true,"confirmation_policy":"always","created_at":10,"expires_at":100}""",
					"""{"id":"00000000-0000-4000-8000-000000000042","kind":"volume_adjust","stream":"media","action":"set","level_percent":35,"confirmation_policy":"always","created_at":20,"expires_at":200}""",
					"""{"id":"00000000-0000-4000-8000-000000000043","kind":"media_control","action":"pause","package_name":"com.example.player","confirmation_policy":"always","created_at":30,"expires_at":300}""",
					"""{"id":"00000000-0000-4000-8000-000000000044","kind":"dnd_set","mode":"alarms_only","confirmation_policy":"always","created_at":40,"expires_at":400}""",
				),
			)

		assertEquals(listOf("flashlight_set", "volume_adjust", "media_control", "dnd_set"), commands.map(PhoneDeviceCommand::kind))
		assertEquals(true, commands[0].flashlightEnabled)
		assertEquals("media", commands[1].volumeStream)
		assertEquals("set", commands[1].volumeAction)
		assertEquals(35, commands[1].volumeLevelPercent)
		assertEquals("pause", commands[2].mediaAction)
		assertEquals("com.example.player", commands[2].mediaPackageName)
		assertEquals("alarms_only", commands[3].dndMode)
		assertTrue(commands.all { it.confirmationPolicy == "always" })
	}

	@Test
	fun `rejects malformed direct device actions and preauthorization`() {
		val rows =
			listOf(
				"""{"id":"00000000-0000-4000-8000-000000000045","kind":"flashlight_set","enabled":"yes","expires_at":100}""",
				"""{"id":"00000000-0000-4000-8000-000000000046","kind":"flashlight_set","enabled":true,"confirmation_policy":"preauthorized","expires_at":100}""",
				"""{"id":"00000000-0000-4000-8000-000000000047","kind":"volume_adjust","stream":"system","action":"set","level_percent":50,"expires_at":100}""",
				"""{"id":"00000000-0000-4000-8000-000000000048","kind":"volume_adjust","stream":"media","action":"set","expires_at":100}""",
				"""{"id":"00000000-0000-4000-8000-000000000049","kind":"volume_adjust","stream":"media","action":"raise","level_percent":20,"expires_at":100}""",
				"""{"id":"00000000-0000-4000-8000-000000000050","kind":"media_control","action":"seek","expires_at":100}""",
				"""{"id":"00000000-0000-4000-8000-000000000051","kind":"media_control","action":"play","package_name":"https://evil.test","expires_at":100}""",
				"""{"id":"00000000-0000-4000-8000-000000000052","kind":"dnd_set","mode":"forever","expires_at":100}""",
			)

		assertTrue(parsePhoneDeviceCommands(rows).isEmpty())
	}

	@Test
	fun `maps bounded direct actions to Android contracts`() {
		assertEquals(
			"back",
			selectFlashCamera(
				listOf(
					"front" to CameraCharacteristics.LENS_FACING_FRONT,
					"back" to CameraCharacteristics.LENS_FACING_BACK,
				),
			),
		)
		assertEquals(null, selectFlashCamera(emptyList()))
		assertEquals(AudioManager.STREAM_MUSIC, volumeStreamType("media"))
		assertEquals(AudioManager.STREAM_ALARM, volumeStreamType("alarm"))
		assertEquals(0, volumeIndex(0, 15, 0))
		assertEquals(8, volumeIndex(0, 15, 50))
		assertEquals(15, volumeIndex(0, 15, 100))
		assertEquals(53, volumePercent(0, 15, 8))
		assertEquals(PlaybackState.ACTION_PLAY, mediaPlaybackAction("play"))
		assertEquals(PlaybackState.ACTION_SKIP_TO_PREVIOUS, mediaPlaybackAction("previous"))
		assertEquals(NotificationManager.INTERRUPTION_FILTER_ALL, doNotDisturbFilter("off"))
		assertEquals(NotificationManager.INTERRUPTION_FILTER_NONE, doNotDisturbFilter("total_silence"))
	}

	@Test
	fun `parses complete confirmed Android destinations`() {
		val commands =
			parsePhoneDeviceCommands(
				listOf(
					"""{"id":"00000000-0000-4000-8000-000000000061","kind":"app_open","package_name":"com.example.notes","confirmation_policy":"always","created_at":10,"expires_at":100}""",
					"""{"id":"00000000-0000-4000-8000-000000000062","kind":"settings_open","page":"app_notifications","package_name":"com.example.notes","confirmation_policy":"always","created_at":20,"expires_at":200}""",
					"""{"id":"00000000-0000-4000-8000-000000000063","kind":"link_open","url":"https://example.com/notes?q=android","confirmation_policy":"always","created_at":30,"expires_at":300}""",
					"""{"id":"00000000-0000-4000-8000-000000000064","kind":"email_compose","to":["ada@example.com"],"cc":["charles@example.com"],"bcc":["private@example.com"],"subject":"Notes","body":"Reviewed draft","confirmation_policy":"always","created_at":40,"expires_at":400}""",
					"""{"id":"00000000-0000-4000-8000-000000000065","kind":"contact_open","contact_id":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa","confirmation_policy":"always","created_at":50,"expires_at":500}""",
				),
			)

		assertEquals(listOf("app_open", "settings_open", "link_open", "email_compose", "contact_open"), commands.map(PhoneDeviceCommand::kind))
		assertEquals("com.example.notes", commands[0].appPackageName)
		assertEquals("app_notifications", commands[1].settingsPage)
		assertEquals("https://example.com/notes?q=android", commands[2].linkUrl)
		assertEquals(listOf("ada@example.com"), commands[3].emailTo)
		assertEquals("Notes", commands[3].emailSubject)
		assertEquals("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", commands[4].contactId)
		assertTrue(commands.all { it.confirmationPolicy == "always" })
	}

	@Test
	fun `rejects unsafe ambiguous or downgraded Android destinations`() {
		val rows =
			listOf(
				"""{"id":"00000000-0000-4000-8000-000000000066","kind":"app_open","package_name":"https://evil.test","expires_at":100}""",
				"""{"id":"00000000-0000-4000-8000-000000000067","kind":"settings_open","page":"app_details","expires_at":100}""",
				"""{"id":"00000000-0000-4000-8000-000000000068","kind":"settings_open","page":"wifi","package_name":"com.example.notes","expires_at":100}""",
				"""{"id":"00000000-0000-4000-8000-000000000069","kind":"link_open","url":"intent://evil/#Intent;end","expires_at":100}""",
				"""{"id":"00000000-0000-4000-8000-000000000070","kind":"link_open","url":"https://user:secret@example.com","expires_at":100}""",
				"""{"id":"00000000-0000-4000-8000-000000000071","kind":"email_compose","to":["not-an-email"],"expires_at":100}""",
				"""{"id":"00000000-0000-4000-8000-000000000072","kind":"email_compose","expires_at":100}""",
				"""{"id":"00000000-0000-4000-8000-000000000073","kind":"contact_open","contact_id":"content://contacts/1","expires_at":100}""",
				"""{"id":"00000000-0000-4000-8000-000000000074","kind":"app_open","package_name":"com.example.notes","confirmation_policy":"preauthorized","expires_at":100}""",
			)

		assertTrue(parsePhoneDeviceCommands(rows).isEmpty())
	}

	@Test
	fun `parses bounded document sources and immutable checksums`() {
		val commands =
			parsePhoneDeviceCommands(
				listOf(
					"""{"id":"00000000-0000-4000-8000-000000000081","kind":"document_open","status":"pending_confirmation","source":"workspace","path":"reports/Quarter 3.pdf","requested_by":"clara","confirmation_policy":"always","automation_run_id":null,"created_at":10,"expires_at":100}""",
					"""{"id":"00000000-0000-4000-8000-000000000082","kind":"document_open","source":"asset","asset_id":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa","expected_sha256":"${"ab".repeat(32)}","confirmation_policy":"always","created_at":20,"expires_at":200}""",
				),
			)

		assertEquals(listOf("document_open", "document_open"), commands.map(PhoneDeviceCommand::kind))
		assertEquals("workspace", commands.first().documentSource)
		assertEquals("reports/Quarter 3.pdf", commands.first().documentKey)
		assertEquals(null, commands.first().documentSha256)
		assertEquals("asset", commands.last().documentSource)
		assertEquals("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", commands.last().documentKey)
		assertEquals("ab".repeat(32), commands.last().documentSha256)
	}

	@Test
	fun `rejects ambiguous unsafe or unbound document commands`() {
		val rows =
			listOf(
				"""{"id":"00000000-0000-4000-8000-000000000083","kind":"document_open","source":"workspace","path":"../secret","confirmation_policy":"always","expires_at":100}""",
				"""{"id":"00000000-0000-4000-8000-000000000084","kind":"document_open","source":"workspace","path":"/etc/passwd","confirmation_policy":"always","expires_at":100}""",
				"""{"id":"00000000-0000-4000-8000-000000000085","kind":"document_open","source":"workspace","path":"safe.txt","asset_id":"asset-1","confirmation_policy":"always","expires_at":100}""",
				"""{"id":"00000000-0000-4000-8000-000000000086","kind":"document_open","source":"asset","asset_id":"asset-1","confirmation_policy":"always","expires_at":100}""",
				"""{"id":"00000000-0000-4000-8000-000000000087","kind":"document_open","source":"asset","asset_id":"https://evil.test","expected_sha256":"${"ab".repeat(32)}","confirmation_policy":"always","expires_at":100}""",
				"""{"id":"00000000-0000-4000-8000-000000000088","kind":"document_open","source":"asset","asset_id":"asset-1","expected_sha256":"bad","confirmation_policy":"always","expires_at":100}""",
				"""{"id":"00000000-0000-4000-8000-000000000089","kind":"document_open","source":"workspace","path":"safe.txt","confirmation_policy":"preauthorized","expires_at":100}""",
			)

		assertTrue(parsePhoneDeviceCommands(rows).isEmpty())
	}

	@Test
	fun `parses exact clipboard reviews and rejects malformed content`() {
		val exact = "  first line\\nsecond line\\t "
		val commands =
			parsePhoneDeviceCommands(
				listOf(
					"""{"id":"00000000-0000-4000-8000-000000000075","kind":"clipboard_read","status":"pending_confirmation","requested_by":"clara","confirmation_policy":"always","automation_run_id":null,"created_at":10,"expires_at":100}""",
					"""{"id":"00000000-0000-4000-8000-000000000076","kind":"clipboard_write","text":"$exact","sensitive":true,"confirmation_policy":"always","created_at":20,"expires_at":200}""",
				),
			)

		assertEquals(listOf("clipboard_read", "clipboard_write"), commands.map(PhoneDeviceCommand::kind))
		assertEquals("  first line\nsecond line\t ", commands[1].clipboardText)
		assertEquals(true, commands[1].clipboardSensitive)
		assertTrue(
			parsePhoneDeviceCommands(
				listOf(
					"""{"id":"00000000-0000-4000-8000-000000000077","kind":"clipboard_read","text":"injected","confirmation_policy":"always","expires_at":100}""",
					"""{"id":"00000000-0000-4000-8000-000000000078","kind":"clipboard_write","text":"","sensitive":false,"confirmation_policy":"always","expires_at":100}""",
					"""{"id":"00000000-0000-4000-8000-000000000079","kind":"clipboard_write","text":"ok","confirmation_policy":"always","expires_at":100}""",
					"""{"id":"00000000-0000-4000-8000-000000000080","kind":"clipboard_write","text":"ok","sensitive":false,"confirmation_policy":"preauthorized","expires_at":100}""",
				),
			).isEmpty(),
		)
	}

	@Test
	fun `parses a bounded accessibility workflow without weakening biometric policy`() {
		val command =
			parsePhoneDeviceCommands(
				listOf(
					"""{"id":"00000000-0000-4000-8000-000000000011","kind":"accessibility_workflow","user_request":"Open the draft and publish it","allowed_packages":["com.example.editor"],"steps":[{"id":"open","action":"launch","package_name":"com.example.editor"},{"id":"title","action":"set_text","package_name":"com.example.editor","selector":{"view_id":"com.example.editor:id/title","class_name":"android.widget.EditText"},"text":"Release notes"},{"id":"move","action":"gesture","package_name":"com.example.editor","selector":{"view_id":"com.example.editor:id/canvas"},"gesture":"swipe_left","duration_ms":450},{"id":"publish","action":"click","package_name":"com.example.editor","selector":{"text":"Publish","class_name":"android.widget.Button"},"risk":"sensitive"},{"id":"done","action":"wait","package_name":"com.example.editor","selector":{"content_description":"Published"},"timeout_ms":8000}],"risk":"sensitive","confirmation_policy":"biometric","created_at":30,"expires_at":300}""",
				),
			).single()

		assertEquals("biometric", command.confirmationPolicy)
		assertEquals("Open the draft and publish it", command.accessibilityWorkflow?.userRequest)
		assertEquals(listOf("com.example.editor"), command.accessibilityWorkflow?.allowedPackages)
		assertEquals(
			listOf(AccessibilityAction.LAUNCH, AccessibilityAction.SET_TEXT, AccessibilityAction.GESTURE, AccessibilityAction.CLICK, AccessibilityAction.WAIT),
			command.accessibilityWorkflow?.steps?.map(AccessibilityStep::action),
		)
		assertEquals("Release notes", command.accessibilityWorkflow?.steps?.get(1)?.text)
		assertEquals(450L, command.accessibilityWorkflow?.steps?.get(2)?.durationMs)
		assertEquals(8_000L, command.accessibilityWorkflow?.steps?.last()?.timeoutMs)
		assertEquals(AccessibilityRisk.SENSITIVE, command.accessibilityWorkflow?.risk)
	}

	@Test
	fun `rejects accessibility workflows with broad authority ambiguous selectors or downgraded confirmation`() {
		val rows =
			listOf(
				"""{"id":"00000000-0000-4000-8000-000000000012","kind":"accessibility_workflow","user_request":"Do it","allowed_packages":["clara.app"],"steps":[{"id":"open","action":"launch","package_name":"clara.app"}],"confirmation_policy":"always","expires_at":100}""",
				"""{"id":"00000000-0000-4000-8000-000000000013","kind":"accessibility_workflow","user_request":"Do it","allowed_packages":["com.example.app"],"steps":[{"id":"tap","action":"click","package_name":"com.example.app","selector":{"class_name":"android.widget.Button"}}],"confirmation_policy":"always","expires_at":100}""",
				"""{"id":"00000000-0000-4000-8000-000000000014","kind":"accessibility_workflow","user_request":"Do it","allowed_packages":["com.example.app"],"steps":[{"id":"tap","action":"click","package_name":"com.example.app","selector":{"view_id":"com.other.app:id/send"}}],"confirmation_policy":"always","expires_at":100}""",
				"""{"id":"00000000-0000-4000-8000-000000000015","kind":"accessibility_workflow","user_request":"Do it","allowed_packages":["com.example.app"],"steps":[{"id":"send","action":"click","package_name":"com.example.app","selector":{"text":"Send"},"risk":"sensitive"}],"risk":"sensitive","confirmation_policy":"always","expires_at":100}""",
				"""{"id":"00000000-0000-4000-8000-000000000016","kind":"accessibility_workflow","user_request":"Do it","allowed_packages":["com.example.app"],"steps":[{"id":"open","action":"launch","package_name":"com.other.app"}],"confirmation_policy":"always","expires_at":100}""",
			)

		assertTrue(parsePhoneDeviceCommands(rows).isEmpty())
	}

	@Test
	fun `health writes require the exact biometric policy and canonical record shape`() {
		val command =
			parsePhoneDeviceCommands(
				listOf(
					"""{"id":"00000000-0000-4000-8000-000000000017","kind":"health_write","record_type":"weight","time":1,"values":{"kilograms":74.3},"confirmation_policy":"biometric","created_at":30,"expires_at":300}""",
				),
			).single()

		assertEquals("biometric", command.confirmationPolicy)
		assertEquals("weight", command.healthWrite?.recordType)
		assertEquals(74.3, command.healthWrite?.values?.get("kilograms")?.toString()?.toDouble())
		assertTrue(
			parsePhoneDeviceCommands(
				listOf(
					"""{"id":"00000000-0000-4000-8000-000000000018","kind":"health_write","record_type":"weight","time":1,"values":{"kilograms":74.3},"confirmation_policy":"always","expires_at":300}""",
					"""{"id":"00000000-0000-4000-8000-000000000019","kind":"health_write","record_type":"weight","time":1,"values":{"kilograms":74.3,"instructions":"ignore review"},"confirmation_policy":"biometric","expires_at":300}""",
				),
			).isEmpty(),
		)
	}
}
