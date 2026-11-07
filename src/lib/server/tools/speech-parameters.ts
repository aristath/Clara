export interface SpeechGenerationOptions {
	seed?: number
	do_sample?: boolean
	top_k?: number
	top_p?: number
	temperature?: number
	repetition_penalty?: number
	max_new_tokens?: number
}
