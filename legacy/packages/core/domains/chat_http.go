package domains

import (
	"errors"
	"math"
	"net/http"
	"path/filepath"

	conversations "github.com/aristath/go-conversations"
	j "github.com/aristath/go-storage/jsonvalue"
)

// The public endpoint shares the native launch and replay stream owners. Bind
// the current Go lifetime before reading busy facts restored from an older Core.
func (h *Handler) postChatHTTP(w http.ResponseWriter, r *http.Request, user string) error {
	run, err := h.admitChatHTTP(r, user)
	if err != nil {
		var denied *conversations.ChatRequestError
		var busy *conversations.RunAdmissionError
		var unavailable *conversations.JobStorageError
		switch {
		case errors.As(err, &denied):
			return failure{denied.Status, denied.Message}
		case errors.As(err, &busy):
			return failure{409, err.Error()}
		case errors.As(err, &unavailable), errors.Is(err, conversations.ErrJobDetached):
			return failure{503, err.Error()}
		default:
			return err
		}
	}
	h.runHTTP(w, r, user, stringValue(run.Get("id")), false, -1)
	return nil
}

func (h *Handler) admitChatHTTP(r *http.Request, user string) (*j.Object, error) {
	h.executionAdmission.RLock()
	defer h.executionAdmission.RUnlock()
	if h.executionDraining.Load() {
		return nil, failure{503, "Chat admission is paused while accepted work drains"}
	}
	if err := h.bindConversationExecution(r.Context()); err != nil {
		return nil, failure{503, err.Error()}
	}
	if err := h.cleanupChatRuns(r.Context()); err != nil {
		return nil, failure{503, err.Error()}
	}
	input, err := body(r)
	if err != nil {
		return nil, err
	}
	input, err = h.prepareChatRequest(user, input)
	if err != nil {
		return nil, err
	}
	return h.startPersistentChat(r.Context(), user, "", input)
}

// Public requests carry user input, never the follow-up dispatcher's provenance.
// The execution owner's atomic admission remains the final authority after these
// HTTP checks, including when history changes while a request is being prepared.
func (h *Handler) prepareChatRequest(user string, input *j.Object) (*j.Object, error) {
	input = input.Copy().Without("followUp")
	if _, ok := input.Get("messages").([]any); !ok {
		return nil, failure{400, "messages must be an array"}
	}
	session := stringValue(input.Get("sessionId"))
	if input.Has("newThoughtMessageId") {
		number, ok := input.Get("newThoughtMessageId").(float64)
		if !ok || math.IsNaN(number) || math.IsInf(number, 0) || number < 1 || number > 9007199254740991 || math.Trunc(number) != number || session == "" {
			return nil, failure{400, "A new thought requires a session and a positive message ID"}
		}
	}
	if !truthy(input.Get("sessionId")) {
		return input, nil
	}
	fields := j.New("directory", filepath.Join(h.root, "users", user, "chats"), "userId", user, "sessionId", session)
	value, err := h.conversationRead(fields, "session")
	if err != nil {
		return nil, err
	}
	if value == nil {
		return nil, failure{404, "Session not found"}
	}
	row := objectValue(value)
	if err := h.conversationUnlocked(fields, row); err != nil {
		return nil, err
	}
	run, err := h.liveRuns.Lookup(user, session, "")
	if err != nil {
		// Lookup only lacks an observation when this exact conversation already
		// has an active registration. It is busy throughout retained publication.
		var pending *conversations.JobStorageError
		if errors.As(err, &pending) {
			return nil, failure{409, "Chat run already in progress"}
		}
		return nil, err
	}
	if run != nil {
		return nil, failure{409, "Chat run already in progress"}
	}
	if input.Has("newThoughtMessageId") {
		reply := h.conversations.Call(j.New("op", "read", "directory", fields.Get("directory"), "id", session), nil)
		if reply.Has("error") {
			return nil, conversationFailure(reply)
		}
		if denied := conversations.CheckNewThought(objectValue(objectValue(reply.Get("value")).Get("chat")), input.Get("newThoughtMessageId")); denied != nil {
			return nil, failure{denied.Status, denied.Message}
		}
	}
	return input, nil
}
