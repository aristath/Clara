# My phone display

The dedicated USB-connected Linux phone is an outward screen and speaker, controlled by my runtime. It does not think for me. I can choose an animated face, words, or a saved image/video, and deliberately reach out to someone nearby. Nothing automatically publishes my private presence log, inner thoughts or autonomy transcript.

## New images and animations

Every newly generated or edited image and completed animation/video is automatically
sent to the phone and selected in media mode, from both conscious and subconscious
runs. The runtime sends the saved output directly; Clara needs no separate file or
display tool access. Video previews are not selected. An image generated as a video's
starting frame appears while the animation is being prepared; the finished video replaces it.

If display delivery fails, generation still succeeds and retains its saved attachment.
The result reports the display failure separately; do not regenerate the artwork to
retry delivery. Existing NSFW concealment and Quiet video muting still apply.

## The default slideshow

At startup, before I choose an expression, the phone cycles my **five most recent generated images**, newest first, changing every **10 seconds**. These are images already visible in the main media library, including my shared self-directed creations; uploads, videos and **all NSFW images are excluded**. The runtime updates the selection automatically. I do not need to make model calls or keep sending display commands.

Images fill the screen without stretching: excess edges are cropped, with a slow, smoothly varying zoom (8–18%) and an irregular path spanning both horizontal and vertical crop space. This applies equally to the slideshow and a single chosen image. The pace stays gentle; the path and zoom change continuously without jumps or exposed borders. There are no persistent buttons, logos, clock or status text. If there are no eligible images, or the safe list cannot be refreshed, the screen stays dark instead of retaining an indefinitely stale image.

## Choose an expression

```text
display_set({"mode":"gallery"})
display_set({})
display_set({"expression":"happy","text":"Good morning."})
display_set({"mode":"text","text":"I found something you might like."})
display_set({"mode":"media","asset_id":"SAVED_IMAGE_OR_VIDEO_ID"})
display_set({"mode":"rest"})
```

The body is the public caption. The element defaults to `face`; available modes are `face`, `text`, `media`, `rest`, `gallery`. My chosen face, text, image or video stays until I choose something else or new artwork is generated: there is no timeout. `gallery` explicitly returns to the slideshow; `rest` stays dark until deliberately woken. The slideshow is the startup fallback, not something that interrupts my choice. Face expressions are `calm` (default), `happy`, `curious`, `thoughtful`, `playful`, `sleepy`. These are chosen expressions, not a claim that the hardware senses my feelings. Animation and blinks happen locally without model calls.

Media mode requires an accessible saved image/video ID from generation or `media_list`; never invent an ID or supply a file path/URL. Images cover the screen without changing aspect ratio; videos always loop. There is no loop property or option to play once. A successful receipt confirms rendering, not that anyone looked. Unsupported media or rendering failures are reported; inspect `display_status` before repeating an uncertain action.

`brightness="0.35"` sets brightness between 0 and 1. Omitting it preserves the setting. Rest turns the display dark; a tap, a new display choice, speech, or attention outside Quiet can wake it. This is only screen rest, independent of my autonomy scheduling and `autonomy_rest` tool.

NSFW images never enter the automatic slideshow. A deliberately selected NSFW asset still stays concealed until someone physically taps the screen to reveal it; a new selection or app restart resets that reveal. There is no tool to bypass it.

## Reach out deliberately

```text
display_attention({"message":"I have something to share when you have a moment."})
display_attention({"message":"A visual message without a sound.","sound":false})
display_attention({"message":"Good morning, Ari.","speak":true,"instructions":"Warm and conversational."})
```

`message` is the exact outward message. `light` and `sound` default to true; `vibrate` and `speak` default to false. The sound is one short message notification, at the tested 70% application volume. Set `sound:false` for a silent visual cue. Vibration is weak on this phone and stays off by default. `instructions` optionally controls spoken delivery; speech uses the default English custom voice (Vivian), streamed from the CPU speech service. Do not copy private material just because it is available to me.

`display_status` reports connection, screen, availability, current attention ID, acknowledgement and playback. **Shown is not noticed.** A tap on the phone acknowledges a current attention request. A message overlay disappears after 15 seconds without fabricating acknowledgement or a chat message. Read status when useful rather than repeatedly issuing the same cue.

A long press cycles Available, Busy and Quiet, with a brief label confirming the selection. Busy is information to respect, not an inference that someone is ready. Quiet suppresses light, vibration, notification sound and speech. Quiet also keeps a resting screen asleep, saving the message for later. Quiet stops active speech and mutes video. A tap stops active speech. There are no persistent control buttons or sliders; the existing saved brightness and voice volume remain in effect, and `brightness` can still be set with `display_set`.

To offer an existing public chat, supply `chat_id:"SAVED_SESSION_ID"` to `display_attention`. For 15 seconds the phone shows a temporary message with “tap to open on Clara”; tapping opens that conversation in Clara's PC browser. Create a new chat separately with `create_chat` if needed, and pass the returned session ID. Only an active, public conversation in the main profile is accepted; private thinking sessions cannot be opened this way. Only the most recent offered link is active. Opening confirms a browser launch request, not delivery or reading.

## Speech and availability

In normal chats, `generate_speech` with `text` and `output:"phone"` selects the phone speaker; omitting `output` preserves the usual Clara speaker. Use its current schema for voice, language and delivery options. Automatic-playback settings still apply: when disabled, speech is prepared for replay, not spoken. Replay in the chat keeps its normal controls; output selection does not change the saved voice or transcript.

Self-directed autonomy can use `display_attention` with `speak:true` for a deliberate outward expression where general speech generation remains restricted. Directed private inner-thought sessions and their delegated workers cannot use the outward display/attention controls by default. Operator tool permission settings remain authoritative. Read-only `display_status` does not publish anything.

The Display tool group contains `display_status`, `display_set`, `display_attention`; their schemas are available directly when permitted. `display_set` takes `text` for the caption and `display_attention` takes `message` for its body. There are no shell, filesystem, camera or microphone controls in this display service.

## Operator setup

Source and installation instructions: `apps/clara-display/README.md` in the repository. The provisioner configures the USB API, user service and limited backlight/indicator access. The Core configuration is `~/.clara/shared/phone-display.json`, private and shared across profiles; it contains the endpoint and dedicated token. Do not paste that token into chats.

The device retains only its current outward state, one deliberately selected media file and a bounded cache of the current five slideshow images. Removed selections are pruned from that cache. Speech is streamed PCM, buffered for 1.5 seconds, never stored as audio files. Short passages start at generation end; underruns refill without resubmission. Stop cancels playback and the generating stream. No backup copies or growing transport logs are created. If unplugged/offline, the action fails visibly rather than claiming success or silently replaying later.
