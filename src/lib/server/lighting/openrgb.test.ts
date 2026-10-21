import { createServer, type Socket } from "node:net"
import { once } from "node:events"
import { afterEach, expect, it } from "vitest"
import { OpenRgb, parseDevice } from "./openrgb"
import { expandColors } from "./animations"

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
	await Promise.all(cleanups.splice(0).map((f) => f()))
})
function u32(...values: number[]) {
	const b = Buffer.alloc(values.length * 4)
	values.forEach((v, i) => b.writeUInt32LE(v, i * 4))
	return b
}
function u16(value: number) {
	const b = Buffer.alloc(2)
	b.writeUInt16LE(value)
	return b
}
function text(value: string) {
	const b = Buffer.from(value + "\0")
	return Buffer.concat([u16(b.length), b])
}
function descriptor(colors: string[], board = true) {
	const mode = Buffer.concat([text("Direct"), u32(...Array<number>(12).fill(0)), u16(1), Buffer.from([1, 2, 3, 0])])
	const zone = (name: string, count: number, max = count) =>
		Buffer.concat([text(name), u32(1, 0, max, count), u16(0)])
	const all = board ? ["112233", ...colors] : ["aabbcc"]
	const body = Buffer.concat([
		u32(board ? 0 : 2),
		text(board ? "ASUS ROG STRIX B650E-I GAMING WIFI" : "GPU"),
		text("ASUS"),
		text(board ? "ASUS Aura USB Mainboard Device" : "GPU"),
		text("v1"),
		text("serial"),
		text(board ? "HID: /dev/hidraw1" : "I2C GPU"),
		u16(1),
		u32(0),
		mode,
		u16(board ? 2 : 1),
		...(board
			? [zone("Aura Mainboard", 1), zone("Addressable RGB Header 1", colors.length, 500)]
			: [zone("GPU", 1)]),
		u16(all.length),
		...all.map((_, i) => Buffer.concat([text("LED " + i), u32(i)])),
		u16(all.length),
		...all.map((c) => Buffer.concat([Buffer.from(c, "hex"), Buffer.from([0])])),
	])
	return Buffer.concat([u32(body.length + 4), body])
}

async function server(initial = expandColors(["800000", "000080"])) {
	let colors = initial
	const packets: { device: number; id: number; body: Buffer }[] = []
	const sockets = new Set<Socket>()
	const listener = createServer((socket) => {
		sockets.add(socket)
		socket.on("close", () => sockets.delete(socket))
		let buffer = Buffer.alloc(0)
		socket.on("data", (chunk: Buffer) => {
			buffer = Buffer.concat([buffer, chunk])
			while (buffer.length >= 16 && buffer.length >= 16 + buffer.readUInt32LE(12)) {
				const device = buffer.readUInt32LE(4),
					id = buffer.readUInt32LE(8),
					size = buffer.readUInt32LE(12),
					body = buffer.subarray(16, 16 + size)
				buffer = buffer.subarray(16 + size)
				packets.push({ device, id, body })
				let response: Buffer | undefined
				if (id === 40) response = u32(6)
				if (id === 0) response = u32(2)
				if (id === 1) response = descriptor(colors, device === 1)
				if (id === 1000) colors = Array<string>(body.readUInt32LE(4)).fill("000000")
				if (id === 1051)
					colors = Array.from({ length: body.readUInt16LE(8) }, (_, i) =>
						body.subarray(10 + i * 4, 13 + i * 4).toString("hex"),
					)
				if (response) {
					const frame = Buffer.concat([Buffer.from("ORGB"), u32(device, id, response.length), response])
					socket.write(frame.subarray(0, 7))
					socket.write(frame.subarray(7))
				}
			}
		})
	})
	listener.listen(0, "127.0.0.1")
	await once(listener, "listening")
	const address = listener.address()
	if (!address || typeof address === "string") throw Error("No port")
	cleanups.push(async () => {
		for (const s of sockets) s.destroy()
		await new Promise<void>((resolve) => listener.close(() => resolve()))
	})
	return { port: address.port, packets, colors: () => colors }
}

it("parses protocol-3 modes, zone bounds and RGB bytes accurately", () => {
	const parsed = parseDevice(1, descriptor(expandColors(["123456", "abcdef"])))
	expect(parsed.zones[1]).toMatchObject({ min: 0, max: 500, count: 24 })
	expect(parsed.colors).toEqual(["112233", ...expandColors(["123456", "abcdef"])])
	expect(() => parseDevice(1, Buffer.from([0, 0, 0, 0]))).toThrow()
})
it("handles fragmented TCP frames, configures an empty header and addresses only the fan zone", async () => {
	const sdk = await server([]),
		client = await OpenRgb.connect(sdk.port)
	try {
		expect(await client.read()).toEqual([])
		await client.prepare()
		await client.write(expandColors(["ff0000", "0000ff"]))
		expect(await client.read()).toEqual(expandColors(["ff0000", "0000ff"]))
		expect(sdk.packets.filter((p) => [1000, 1100, 1051].includes(p.id)).every((p) => p.device === 1)).toBe(true)
		expect(sdk.packets.find((p) => p.id === 1051)?.body.readUInt32LE(4)).toBe(1)
		await expect(client.write(["wrong"])).rejects.toThrow()
	} finally {
		client.close()
	}
})
