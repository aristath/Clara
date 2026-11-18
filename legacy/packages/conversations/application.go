package conversations

import (
	"errors"
	"fmt"
	"math"
	"path/filepath"
	"sort"
	"strings"

	j "github.com/aristath/go-storage/jsonvalue"
	"golang.org/x/text/collate"
	"golang.org/x/text/language"
)

func sessionRecord(chat *Object) *Object {
	metadata := obj(chat.Get("metadata"))
	record := metadata.Copy()
	record.Set("meta", string(Encode(metadata.Get("meta"))))
	record.Set("latest_message", nil)
	messages := arr(chat.Get("messages"))
	for i := len(messages) - 1; i >= 0; i-- {
		message := obj(messages[i])
		if message.Get("state") == "final" {
			record.Set("latest_message", string(Encode(message.Get("content"))))
			break
		}
	}
	return record
}

func internalSession(meta *Object) bool {
	return worker(meta) || thoughtMetadata(meta) || parseAutonomyMetadata(string(Encode(meta))) != nil
}

// ContextMetadata uses the same validated internal-session classifications as
// storage, privacy and scheduling. Context callers must not infer them from text.
func ContextMetadata(meta *Object) *Object {
	autonomy := parseAutonomyMetadata(string(Encode(meta)))
	var workerMeta *Object
	if worker(meta) {
		workerMeta = meta
	}
	inner := thoughtMetadata(meta)
	profile := str(obj(workerMeta.Get("system")).Get("profile"))
	if profile == "" {
		profile = "chat"
		if inner {
			profile = "inner_thought"
		} else if obj(autonomy.Get("system")).Get("autonomyKind") == "generic" {
			profile = "inner_autonomy"
		}
	}
	mode := "chat"
	if inner || profile == "inner_thought" {
		mode = "subconscious"
	} else if obj(autonomy.Get("system")).Get("autonomyKind") == "generic" || profile == "inner_autonomy" {
		mode = "autonomy"
	}
	return New("worker", workerMeta, "autonomy", autonomy, "innerThought", inner, "internal", internalSession(meta), "mode", mode, "profile", profile, "privateWorker", workerMeta != nil && IsInnerProfile(profile))
}

func (a *autonomyRequest) storeSession(id string) (*Object, error) {
	row, damaged, err := a.privacyRead(str(a.q.Get("directory")), id)
	if err != nil || row == nil {
		return nil, err
	}
	chat := obj(row.Get("chat"))
	record := sessionRecord(chat)
	if damaged != nil {
		record.Set("history_error", fmt.Sprintf("Conversation %s.md needs repair: %s", id, damaged.Error()))
	}
	if summaries := obj(a.q.Get("sessionSummaries")); summaries != nil {
		summaries.Ensure(str(a.q.Get("directory"))).Set(id, record.Without("latest_message", "history_error"))
	}
	return record, nil
}
func (a *autonomyRequest) applicationSession(id string) (*Object, error) {
	record, err := a.storeSession(id)
	if record != nil && parseAutonomyMetadata(str(record.Get("meta"))) != nil {
		return nil, nil
	}
	return record, err
}

func (a *autonomyRequest) publicSession(record *Object) (*Object, error) {
	if record == nil {
		return nil, nil
	}
	metadata := privacyRow(record)
	private := privacyPrivate(metadata)
	locked := private && containsAny(arr(a.q.Get("unlocked")), record.Get("id")) == false
	name := record.Get("name")
	if locked {
		name = privacyMasked(metadata)
	}
	result := New()
	for _, key := range []string{"id", "created_at", "updated_at", "agent_id", "name_source"} {
		if record.Has(key) {
			result.Set(key, record.Get(key))
		}
	}
	result.Set("name", name)
	result.Set("archived_at", record.Get("archived_at"))
	result.Set("latest_message", nil)
	if !locked && truth(record.Get("latest_message")) {
		content, err := Decode([]byte(str(record.Get("latest_message"))))
		if err != nil {
			content = record.Get("latest_message")
		}
		result.Set("latest_message", displayChatContent(content))
	}
	meta := obj(metadata.Get("meta"))
	effort := meta.Get("reasoning_effort")
	if !isString(effort) {
		effort = nil
	}
	result.Set("reasoning_effort", effort)
	brain := "normal"
	if meta.Get("chat_brain") == "subconscious" {
		brain = "subconscious"
	}
	result.Set("chat_brain", brain)
	result.Set("private", private)
	result.Set("locked", locked)
	result.Set("listening_mode", "disabled")
	accessLocked, err := a.privacyLocked(metadata, str(a.q.Get("userId")), str(a.q.Get("directory")), arr(a.q.Get("unlocked")))
	if err != nil {
		return nil, err
	}
	mode := meta.Get("listening_mode")
	if !truth(record.Get("archived_at")) && !accessLocked && (mode == "wake" || mode == "always-on") {
		result.Set("listening_mode", mode)
	}
	advanced, unread := false, false
	if !truth(record.Get("history_error")) {
		advanced, err = a.toolAccess().advanced(str(record.Get("id")))
		if err != nil {
			return nil, err
		}
		if !locked {
			row, failure := a.stateRead(str(a.q.Get("directory")), str(record.Get("id")))
			if failure == nil {
				state, failure := conversationReadState(obj(row.Get("chat")))
				unread = failure == nil && len(obj(state.Get("pending")).Keys()) > 0
			}
		}
	}
	result.Set("advanced_tools_enabled", advanced)
	result.Set("unread", unread)
	if record.Has("history_error") {
		result.Set("history_error", record.Get("history_error"))
	}
	return result, nil
}

func containsAny(values []any, value any) bool {
	for _, candidate := range values {
		if j.DeepEqual(candidate, value) {
			return true
		}
	}
	return false
}

func (a *autonomyRequest) application() (any, error) {
	directory, id, command := str(a.q.Get("directory")), str(a.q.Get("sessionId")), str(a.q.Get("command"))
	switch command {
	case "run-records":
		return a.chatRunRecords()
	case "internal":
		return internalSession(privacyMeta(obj(a.q.Get("row")).Get("meta"))), nil
	case "store-session":
		return a.storeSession(id)
	case "phone-target":
		record, err := a.storeSession(id)
		if err != nil {
			return nil, err
		}
		if record == nil {
			known := obj(obj(a.q.Get("sessionSummaries")).Get(directory)).Has(id)
			deleted := strings.HasPrefix(str(a.guard.Ensure("files").Get(filepath.Join(directory, id+".md"))), "deleted:")
			if known && !deleted {
				return nil, stateStorage(errors.New("Conversation metadata is unavailable; restore the record before offering its phone link"))
			}
			return false, nil
		}
		metadata := privacyRow(record)
		return !truth(record.Get("archived_at")) && !privacyPrivate(metadata) && !truth(obj(metadata.Get("meta")).Get("system")), nil
	case "session":
		return a.applicationSession(id)
	case "public-session":
		return a.publicSession(obj(a.q.Get("row")))
	case "get-public":
		record, err := a.applicationSession(id)
		if err != nil {
			return nil, err
		}
		return a.publicSession(record)
	case "list", "store-sessions":
		if err := a.chatDirectories(directory); err != nil {
			return nil, err
		}
		files, err := Files(directory)
		if err != nil {
			return nil, stateStorage(err)
		}
		records := []*Object{}
		for _, value := range files {
			id := str(obj(value).Get("id"))
			record, err := a.storeSession(id)
			if err != nil {
				record = New("id", id, "name", "Conversation needs repair", "name_source", "manual", "created_at", 0, "updated_at", 0, "agent_id", nil, "archived_at", nil, "meta", "{}", "latest_message", nil, "history_error", fmt.Sprintf("Conversation %s.md needs repair: %s", id, err.Error()))
				if cached := obj(obj(obj(a.q.Get("sessionSummaries")).Get(directory)).Get(id)); cached != nil {
					record = cached.Copy().Merge(New("latest_message", nil, "history_error", record.Get("history_error")))
				}
			}
			if record == nil || command == "list" && (internalSession(privacyMeta(record.Get("meta"))) || truth(record.Get("archived_at")) != truth(a.q.Get("archived"))) {
				continue
			}
			if command == "list" {
				// Project while this conversation is still in the document cache;
				// a second archive-wide pass would parse long histories again.
				public, err := a.publicSession(record)
				if err != nil {
					return nil, err
				}
				if a.q.Get("listeningOnly") == true && public.Get("listening_mode") == "disabled" {
					continue
				}
				record = public
			}
			records = append(records, record)
		}
		summaries := obj(obj(a.q.Get("sessionSummaries")).Get(directory))
		present := map[string]bool{}
		for _, value := range files {
			present[str(obj(value).Get("id"))] = true
		}
		for _, id := range summaries.Keys() {
			if !present[id] {
				if a.q.Get("requireKnown") == true && !strings.HasPrefix(str(a.guard.Ensure("files").Get(filepath.Join(directory, id+".md"))), "deleted:") {
					// Admission cannot infer idle from a previously observed file
					// disappearing. Confirmed native deletion has its own guard.
					records = append(records, obj(summaries.Get(id)).Copy().Merge(New("id", id, "history_error", fmt.Sprintf("Conversation %s.md is unavailable; restore its history before admitting idle work", id))))
					continue
				}
				summaries.Del(id)
			}
		}
		collator := collate.New(language.English)
		sort.SliceStable(records, func(i, j int) bool {
			difference := num(records[j].Get("updated_at")) - num(records[i].Get("updated_at"))
			if command == "list" && difference != 0 {
				return difference < 0
			}
			return collator.CompareString(str(records[i].Get("id")), str(records[j].Get("id"))) < 0
		})
		result := make([]any, len(records))
		for index, record := range records {
			result[index] = record
		}

		if command == "list" && a.q.Has("limit") {
			limit := j.Number(a.q.Get("limit"))
			n, _ := limit.(float64)
			if math.IsNaN(n) {
				n = 0
			}
			if n < 0 {
				n = math.Max(0, float64(len(result))+math.Trunc(n))
			}
			if n < float64(len(result)) {
				result = result[:int(n)]
			}
		}
		return result, nil
	case "messages", "reactions":
		row, err := a.stateRead(directory, id)
		if err != nil {
			return nil, err
		}
		chat := obj(row.Get("chat"))
		if command == "reactions" {
			reactions := New()
			for _, value := range arr(chat.Get("messages")) {
				message := obj(value)
				if truth(message.Get("reaction")) {
					reactions.Set(string(Encode(message.Get("id"))), message.Get("reaction"))
				}
			}
			return reactions, nil
		}
		pending := New()
		if state, err := conversationReadState(chat); err == nil {
			pending = obj(state.Get("pending"))
		}
		messages := []any{}
		for _, value := range arr(chat.Get("messages")) {
			message := obj(value)
			if !chatRunHasContent(message.Without("actions")) {
				continue
			}
			next := message.Without("compact", "actions")
			token := pending.Get(string(Encode(message.Get("id"))))
			if truth(token) && token == chatRunReplyToken(message) {
				next.Set("read_token", token)
			}
			messages = append(messages, next)
		}
		return messages, nil
	case "search":
		if !wordsPattern.MatchString(lower(str(a.q.Get("query")))) {
			return []any{}, nil
		}
		if err := a.chatDirectories(directory); err != nil {
			return nil, err
		}
		files, err := Files(directory)
		if err != nil {
			return nil, stateStorage(err)
		}
		chats := []any{}
		for _, value := range files {
			row, err := a.stateRead(directory, str(obj(value).Get("id")))
			if err == nil && row != nil {
				chats = append(chats, row.Get("chat"))
			}
		}
		return Search(chats, str(a.q.Get("query")), obj(a.q.Get("options"))), nil
	}
	return nil, errors.New("Unknown conversation application operation")
}
