/* Clara's serialized resident CustomVoice driver. No composer or HTTP defaults:
 * the validated request controls go directly to the same native generator as CLI.
 * stdout: RDY2, then per-request speaker/language ids and length-prefixed s16le
 * chunks; zero length + steps + status.
 * stderr belongs to the service journal. Killing this child cancels generation.
 */
#include "qwen_tts.h"
#include "qwen_json.h"
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <math.h>

static int word(uint32_t n) {
    unsigned char b[4] = {n, n >> 8, n >> 16, n >> 24};
    return fwrite(b, 1, 4, stdout) == 4;
}

static int audio(const float *samples, int n, void *unused) {
    (void)unused;
    /* Keep each event below the facade's 16 KiB PCM event limit. */
    for (int offset = 0; offset < n; offset += 8192) {
        int count = n - offset < 8192 ? n - offset : 8192;
        unsigned char pcm[16384];
        for (int i = 0; i < count; i++) {
            float v = samples[offset + i];
            int16_t s = (int16_t)(fmaxf(-1, fminf(1, v)) * 32767);
            pcm[i * 2] = (uint16_t)s;
            pcm[i * 2 + 1] = (uint16_t)s >> 8;
        }
        if (!word(count * 2) || fwrite(pcm, 2, count, stdout) != (size_t)count) return 1;
    }
    return 0;
}

static double number(const char *json, const char *name) {
    char key[80];
    snprintf(key, sizeof(key), "\"%s\":", name);
    const char *p = strstr(json, key);
    return p ? strtod(p + strlen(key), NULL) : 0;
}

int main(int argc, char **argv) {
    if (argc != 3) return 2;
    setvbuf(stdout, NULL, _IONBF, 0);
    qwen_set_threads(atoi(argv[2]));
    qwen_tts_ctx_t *ctx = qwen_tts_load_ex(argv[1], 1, 1, 0);
    if (!ctx) return 1;
    qwen_kleidi_prepack(ctx);
    qwen_amx_prepack_model_nt(ctx, 0);
    qwen_vnni_prepack_model(ctx);
    ctx->stream = 1;
    ctx->stream_chunk_frames = 4;
    qwen_tts_set_audio_callback(ctx, audio, NULL);
    if (fwrite("RDY2", 1, 4, stdout) != 4) return 1;
    char *line = NULL;
    size_t capacity = 0;
    while (getline(&line, &capacity, stdin) > 0) {
        char *text = NULL, *voice = NULL, *language = NULL, *instructions = NULL;
        qwen_json_extract_string(line, "input", &text, NULL);
        qwen_json_extract_string(line, "voice", &voice, NULL);
        qwen_json_extract_string(line, "language", &language, NULL);
        qwen_json_extract_string(line, "instructions", &instructions, NULL);
        int speaker = voice ? qwen_tts_resolve_speaker(ctx, voice) : -1;
        ctx->speaker_id = speaker;
        /* set_language also chooses a default speaker (Ryan for English).
         * Set only the language token, preserving the requested voice. */
        ctx->language_id = qwen_tts_language_id(language ? language : "English");
        ctx->instruct = instructions;
        ctx->seed = (uint32_t)number(line, "seed");
        ctx->temperature = number(line, "temperature");
        ctx->top_k = number(line, "top_k");
        ctx->top_p = number(line, "top_p");
        ctx->rep_penalty = number(line, "repetition_penalty");
        ctx->max_tokens = number(line, "max_new_tokens");
        float *samples = NULL;
        int count = 0;
        unsigned long long before = qwen_tts_frames_generated();
        if (!word(ctx->speaker_id) || !word(ctx->language_id)) break;
        int status = !text || speaker < 0 ? -1 : qwen_tts_generate(ctx, text, &samples, &count);
        free(samples);
        if (!word(0) || !word(qwen_tts_frames_generated() - before) || !word(status)) break;
        ctx->instruct = NULL;
        free(text); free(voice); free(language); free(instructions);
    }
    free(line);
    qwen_tts_unload(ctx);
    return 0;
}
