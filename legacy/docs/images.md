# Image generation, editing, and attachments

Clara calls the standalone Image Workbench API. The image application owns
models, adapters, presets, characters, settings resolution, accepted jobs,
backend execution, cancellation, recovery, output files, and history. It runs
independently of Clara. Its browser UI and API use the same resolver.

Clara keeps conversation permissions, SOUL and identity composition, the
requested prompt and explicit selections, attachment metadata, and delivery to
the chat and phone. It does not execute image backend scripts or resolve a
second copy of the image catalog.

## Private client configuration

Create `shared/image-app.json` inside Clara's private data directory:

```json
{
  "baseUrl": "http://image-service.invalid:8090",
  "token": "INVALID_EXAMPLE_TOKEN"
}
```

Create the token in the image application's settings. Keep this configuration
outside the repository. An optional `characterId` selects a private character
record containing reusable adapters or appearance. Omit it when Clara's prompt
already supplies the appearance; Clara otherwise explicitly chooses no character.
The application supplies its own default model and presets when omitted.

The current pipeline is Krea2 on ComfyUI. Configure installed model weights,
encoders, VAE, editing adapter, backend mode, and private catalogs in the image
application. For a shared GPU, its router worker uses inference-router as the
sole GPU scheduling authority. Independent external or managed ComfyUI modes do
not require Clara or inference-router.

## Tools and selection

`generate_image` accepts a prompt, optional ordered presets and orientation.
Additional generation controls are available to explicit UI/API requests.
`edit_image` accepts an instruction and one owned image ID or local image path,
plus supported explicit controls. The playbook normalizes only the supplied
arguments; the application resolves defaults, prompt additions, adapter order,
seed and reference geometry.

The media library and context read enabled model controls and compatible
presets through `GET /api/capabilities`. This does not launch an inference
process. Unavailable image catalog data leaves ordinary chat and video controls
usable; the tool schemas remain describable during a service outage.

The bundled `generate-clara-image` playbook is a thin client. Its `tools.json`
contains the tool definitions; `playbook.js` delegates a durable `image_render`
job. Private overrides of these files must use the same API client contract.

## Acceptance, recovery, and cancellation

Clara checkpoints the exact request, its service address, source identity, and
original invocation before submission. The Core job ID is the image app's
stable request ID. A lost response is recovered by inspecting that ID, never by
allocating another request. Pending work uses Clara's existing job observer.
A service address change cannot redirect accepted work to another installation.

Cancellation targets the same ID. The app can reserve a cancellation before a
late submission arrives. A successful output that beats cancellation remains a
successful result. Unknown outcomes remain observable and must not be resubmitted
as fresh work. Damaged checkpoints retain their work and require repair.

The app creates a durable client retention link before Clara publishes an
attachment. Publication can recover from unavailable Clara storage without
another generation. Automatic phone delivery failure leaves the saved image
successful and reports the delivery problem separately.

## Files, editing, and deletion

The image application keeps the authoritative image. Clara stores metadata and
an authenticated reference, without an image copy in its asset directory.
Browser reads use Clara's existing permission checks and stream from the app.
Model reads and display transport use verified anonymous memory rather than
creating a file in Clara's media library. No private token is exposed to the
browser or saved in a generation record.

Editing an app-owned image asks the app to expose its existing output as a
reference using a hard link. It does not download and upload another copy.
Other source images are verified and uploaded by their content identity.
Once accepted, edits remain recoverable even if the original source is removed.

Deleting a Clara attachment releases its retention link. It never deletes the
app's original image. The app shows client links and prevents physical deletion
while attachments still retain it. Files and catalogs remain outside application
releases and survive updates.

The media details dialog shows the final prompt, actual seed, model, dimensions,
sampling controls, references, and selected adapter filenames and strengths.
Regenerating an app-owned output asks the app for a variation of its recorded
settings, preserving frozen inputs while choosing a new seed. Saved style
triggers remain available for video starting-frame composition.
