/** Model identities and native capabilities. Editable defaults belong to the image playbook. */
export const QWEN_IMAGE_MODEL = "qwen-image-2.1-UC-int8_convrot.safetensors"
/** Provenance of the ComfyUI source copied into the CUDA runtime, not a running container ID. */
export const IMAGE_RUNTIME_ID = "29d8f9e66e0a553947b81a2656f8c8c3c673e75ac61463af62838a65cbf93db2"
export const IMAGE_MODELS = {
	krea: { name: "krea2_moody_v3_fp8.safetensors", references: 1 },
	"krea-lusty": { name: "lusty_krea2_q8_0.gguf", references: 1 },
	"qwen-image-2.1": { name: QWEN_IMAGE_MODEL, references: 10 },
} as const
export type ImageModelId = keyof typeof IMAGE_MODELS
