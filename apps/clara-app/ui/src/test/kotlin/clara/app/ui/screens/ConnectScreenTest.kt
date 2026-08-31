package clara.app.ui.screens

import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.put
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Test

class ConnectScreenTest {
	@Test
	fun `parses pipe routes and complete device security state`() {
		val status =
			parseConnectStatus(
				buildJsonObject {
					put("enabled", true)
					put("port", 4100)
					put("rungs", buildJsonArray { add(JsonPrimitive("cloudflare")) })
					put(
						"cloudflare",
						buildJsonObject {
							put("enabled", true)
							put("host", "clara.example.invalid")
							put("path", "/api/pipe/ws")
							put("user", "user-1")
						},
					)
				},
			)
		val devices =
			parsePairedDevices(
				buildJsonObject {
					put(
						"devices",
						buildJsonArray {
							add(
								buildJsonObject {
									put("id", 7)
									put("label", "Nothing Phone")
									put("user", "user-1")
									put("pubkey", "key")
									put("createdAt", 10L)
									put("lastSeen", 20L)
									put("revoked", false)
								},
							)
						},
					)
				},
			)

		assertEquals(listOf("cloudflare"), status?.rungs)
		assertEquals(4100, status?.port)
		assertEquals("clara.example.invalid", status?.cloudflare?.host)
		assertEquals("Nothing Phone", devices.single().label)
	}
}
