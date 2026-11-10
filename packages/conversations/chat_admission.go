package conversations

import j "github.com/aristath/go-storage/jsonvalue"

// ChatRequestError preserves public admission failures found by the canonical
// writer after HTTP preflight, without treating them as queue-busy decisions.
type ChatRequestError struct {
	Status  int
	Message string
}

func (e *ChatRequestError) Error() string { return e.Message }

// CheckNewThought is shared by public preflight and atomic run creation. Only
// the canonical writer can make the final decision against current history.
func CheckNewThought(chat *Object, anchor any) *ChatRequestError {
	metadata := obj(chat.Get("metadata"))
	if internalSession(obj(metadata.Get("meta"))) || truth(metadata.Get("archived_at")) {
		return &ChatRequestError{Status: 400, Message: "New thoughts are available in normal, unarchived chats"}
	}
	return checkThoughtAnchor(chat, anchor)
}

// A private continuation is admitted only for the exact run already bound by
// its native thought owner. Public new-thought preflight remains unchanged.
func checkRunThought(chat *Object, anchor any, user, run string) *ChatRequestError {
	metadata := obj(chat.Get("metadata"))
	meta := obj(metadata.Get("meta"))
	state := obj(meta.Get("innerThought"))
	if user == "clara" && thoughtMetadata(meta) && !truth(metadata.Get("archived_at")) && state.Get("status") == "active" && state.Get("lastRunId") == run {
		return checkThoughtAnchor(chat, anchor)
	}
	return CheckNewThought(chat, anchor)
}

func checkThoughtAnchor(chat *Object, anchor any) *ChatRequestError {
	var last *Object
	for _, value := range arr(chat.Get("messages")) {
		if message := obj(value); message.Get("state") == "final" {
			last = message
		}
	}
	if !strictEqual(last.Get("id"), j.Number(anchor)) || last.Get("role") != "assistant" {
		return &ChatRequestError{Status: 409, Message: "The last message must be Clara's completed response; refresh the chat"}
	}
	return nil
}
