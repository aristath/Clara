"""Compile the real driver against a model-free API double with the language-helper trap."""

import io
import json
import shutil
import struct
import subprocess
import tempfile
import unittest
from pathlib import Path

HEADER = """
#include <stdint.h>
typedef int (*audio_cb)(const float*,int,void*);
typedef struct { int stream,stream_chunk_frames,speaker_id,language_id,top_k,max_tokens;
float temperature,top_p,rep_penalty;char *instruct;uint32_t seed;
audio_cb cb;void *data;} qwen_tts_ctx_t;
void qwen_set_threads(int);
qwen_tts_ctx_t *qwen_tts_load_ex(const char*,int,int,int);
void qwen_kleidi_prepack(qwen_tts_ctx_t*);
void qwen_amx_prepack_model_nt(qwen_tts_ctx_t*,int);
void qwen_vnni_prepack_model(qwen_tts_ctx_t*);
void qwen_tts_set_audio_callback(qwen_tts_ctx_t*,audio_cb,void*);
int qwen_tts_resolve_speaker(qwen_tts_ctx_t*,const char*);
int qwen_tts_language_id(const char*);
void qwen_tts_set_language(qwen_tts_ctx_t*,const char*);
unsigned long long qwen_tts_frames_generated(void);
int qwen_tts_generate(qwen_tts_ctx_t*,const char*,float**,int*);
void qwen_tts_unload(qwen_tts_ctx_t*);
"""
STUB = """
#include "qwen_tts.h"
#include <stdlib.h>
#include <string.h>
#include <stdio.h>
void qwen_set_threads(int n){}
qwen_tts_ctx_t *qwen_tts_load_ex(const char*p,int a,int b,int c){
return calloc(1,sizeof(qwen_tts_ctx_t));}
void qwen_kleidi_prepack(qwen_tts_ctx_t*c){}
void qwen_amx_prepack_model_nt(qwen_tts_ctx_t*c,int n){}
void qwen_vnni_prepack_model(qwen_tts_ctx_t*c){}
void qwen_tts_set_audio_callback(qwen_tts_ctx_t*c,audio_cb cb,void*d){c->cb=cb;c->data=d;}
int qwen_tts_resolve_speaker(qwen_tts_ctx_t*c,const char*n){
return !strcasecmp(n,"vivian")?3065:3061;}
int qwen_tts_language_id(const char*n){return 2050;}
/* Match the pinned engine: choosing English with this helper also selects Ryan. */
void qwen_tts_set_language(qwen_tts_ctx_t*c,const char*n){c->language_id=2050;c->speaker_id=3061;}
static unsigned long long frames=0;
unsigned long long qwen_tts_frames_generated(void){return frames;}
int qwen_tts_generate(qwen_tts_ctx_t*c,const char*t,float**out,int*n){
float sample=.5f;frames++;return c->cb(&sample,1,c->data);}
void qwen_tts_unload(qwen_tts_ctx_t*c){free(c);}
int qwen_json_extract_string(const char*j,const char*key,char**out,void*why){
 char needle[80];snprintf(needle,sizeof(needle),"\\\"%s\\\"",key);
 const char*p=strstr(j,needle);if(!p){*out=NULL;return 0;}
 p=strchr(p+strlen(needle),':');p=strchr(p,'"')+1;const char*end=strchr(p,'"');
 *out=strndup(p,end-p);return 1;
}
"""


@unittest.skipUnless(shutil.which("cc"), "C compiler required for resident driver regression")
class VoiceRoutingTests(unittest.TestCase):
    def test_requested_voice_survives_language_selection_and_each_resident_request(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            (root / "qwen_tts.h").write_text(HEADER)
            (root / "qwen_json.h").write_text(
                "int qwen_json_extract_string(const char*,const char*,char**,void*);\n"
            )
            (root / "stub.c").write_text(STUB)
            driver = Path(__file__).resolve().parents[1] / "qwen-tts-resident.c"
            binary = root / "driver"
            subprocess.run(
                [
                    "cc",
                    "-I",
                    str(root),
                    str(driver),
                    str(root / "stub.c"),
                    "-lm",
                    "-o",
                    str(binary),
                ],
                check=True,
            )
            requests = [
                {
                    "input": "Hello",
                    "voice": voice,
                    "language": "English",
                    "seed": 7,
                    "temperature": 0.9,
                    "top_k": 50,
                    "top_p": 1,
                    "repetition_penalty": 1.05,
                    "max_new_tokens": 20,
                }
                for voice in ["Vivian", "Ryan", "Vivian"]
            ]
            output = subprocess.check_output(
                [str(binary), "model", "1"],
                input="".join(json.dumps(r) + "\n" for r in requests).encode(),
            )
            stream = io.BytesIO(output)
            self.assertEqual(stream.read(4), b"RDY2")
            for expected in [3065, 3061, 3065]:
                self.assertEqual(struct.unpack("<ii", stream.read(8)), (expected, 2050))
                while size := struct.unpack("<I", stream.read(4))[0]:
                    self.assertEqual(len(stream.read(size)), size)
                self.assertEqual(struct.unpack("<Ii", stream.read(8)), (1, 0))
            self.assertEqual(stream.read(), b"")


if __name__ == "__main__":
    unittest.main()
