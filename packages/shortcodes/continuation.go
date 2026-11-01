package shortcodes

var quiet = []string{"presence_write", "inner_thought_start", "inner_thought_return", "inner_thought_terminate", "generate_speech", "play_sfx", "stop_sfx", "set_status", "autonomy_rest", "chat_follow_up"}

func ActionNeedsResult(target string, explicit bool) bool {
	return explicit || !contains(quiet, target)
}
func ContinueAfterResult(status string, needs bool) bool {
	return status == "failed" || status == "unknown" || status == "completed" && needs
}
