import { createServer, type Socket } from "node:net"
import { once } from "node:events"
const expandColors = (values: string[]) => [
	...Array<string>(12).fill(values[0]),
	...Array<string>(12).fill(values[1] ?? values[0]),
]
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

export async function sdkServer(initial = expandColors(["800000", "000080"])) {
	let colors = initial
	const packets: { device: number; id: number; body: Buffer }[] = []
	const writes: string[][] = []
	const sockets = new Set<Socket>()
	const state = { hold: false, rejectReadback: false, failWrite: false, badPacket: false, connections: 0 }
	const listener = createServer((socket) => {
		state.connections++
		sockets.add(socket)
		socket.on("error", () => undefined)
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
				if (state.hold) continue
				let response: Buffer | undefined
				if (id === 40) response = u32(6)
				if (id === 0) response = u32(2)
				if (id === 1) response = descriptor(colors, device === 1)
				if (id === 1000) colors = Array<string>(body.readUInt32LE(4)).fill("000000")
				if (id === 1051) {
					if (state.failWrite) {
						socket.destroy()
						continue
					}
					colors = Array.from({ length: body.readUInt16LE(8) }, (_, i) =>
						body.subarray(10 + i * 4, 13 + i * 4).toString("hex"),
					)
					writes.push([...colors])
					if (state.rejectReadback) colors = Array<string>(24).fill("000000")
				}
				if (response) {
					const frame = Buffer.concat([
						Buffer.from(state.badPacket ? "BAD!" : "ORGB"),
						u32(device, id, response.length),
						response,
					])
					socket.write(frame.subarray(0, 7))
					socket.write(frame.subarray(7))
				}
			}
		})
	})
	listener.listen(0, "127.0.0.1")
	await once(listener, "listening")
	const address = listener.address()
	if (!address || typeof address === "string") throw new Error("Missing test SDK port")
	return {
		address: `127.0.0.1:${address.port}`,
		state,
		packets,
		writes,
		colors: () => [...colors],
		close: async () => {
			for (const socket of sockets) socket.destroy()
			await new Promise<void>((resolve) => listener.close(() => resolve()))
		},
	}
}
