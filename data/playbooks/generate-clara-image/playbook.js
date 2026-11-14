/* global playbook, run, renderImage, finish */
if (!playbook.runId) throw new Error("Image generation requires a durable playbook run ID")
const request = JSON.parse(await run("native:image"))
await finish(await renderImage(request))
