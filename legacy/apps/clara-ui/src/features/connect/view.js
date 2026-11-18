export async function pairingQrDataUrl(payload) {
	const { default: QRCode } = await import("qrcode")
	return QRCode.toDataURL(payload, { width: 280, margin: 2 })
}
export function pendingRevocationIds(value) {
	if (!Array.isArray(value)) throw Error("Unreadable pending revocation")
	return [
		...new Set(
			value.map((value) => {
				if (typeof value !== "number" && typeof value !== "string") throw Error("Unreadable device ID")
				const id = Number(value)
				if (!Number.isSafeInteger(id) || id <= 0) throw Error("Unreadable device ID")
				return id
			}),
		),
	]
}
export function unrevokedDevices(ids, devices) {
	return ids.filter((id) => devices.some((device) => device.id === id && !device.revoked))
}
