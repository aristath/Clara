package conversations

import (
	"errors"
	"fmt"
	"math"
	"regexp"
	"strings"

	j "github.com/aristath/go-storage/jsonvalue"
)

var continuationMessage = regexp.MustCompile(`^(?:(?:ok(?:ay)?|yes|sure)[,.!\s\v\p{Z}\x{feff}]*)?(?:please[\s\v\p{Z}\x{feff}]+)?(?:continue|proceed|go on|keep going|carry on)(?:[\s\v\p{Z}\x{feff}]+please)?[.!\s\v\p{Z}\x{feff}]*$`)

// IsContinuation describes context-free continuation phrases, not short facts.
func IsContinuation(text string) bool {
	return continuationMessage.MatchString(strings.Map(func(r rune) rune {
		if r >= 'A' && r <= 'Z' {
			return r + ('a' - 'A')
		}
		return r
	}, j.Trim(text)))
}

func (a *autonomyRequest) readerSession(id string) (*Object, error) {
	session, err := a.storeSession(id)
	if err != nil {
		return nil, err
	}
	if session == nil {
		return nil, errors.New("Conversation not found")
	}
	directory := str(a.q.Get("directory"))
	locked, err := a.privacyLocked(privacyRow(session), str(a.q.Get("userId")), directory, arr(a.q.Get("unlocked")))
	if err != nil {
		return nil, err
	}
	if locked {
		return nil, errors.New("Session is locked")
	}
	return a.stateRead(directory, id)
}

func readerRows(chat *Object) []*Object {
	rows := []*Object{}
	for _, value := range arr(chat.Get("messages")) {
		row := obj(value)
		if row.Get("role") == "user" && row.Get("state") == "final" {
			rows = append(rows, row)
		}
	}
	return rows
}
func readerText(row *Object) string {
	return SearchableText(obj(row.Get("content")), false, str(row.Get("role")))
}
func readerRequest(chat *Object) any {
	rows := readerRows(chat)
	for index := len(rows) - 1; index >= 0; index-- {
		if !IsContinuation(readerText(rows[index])) {
			return rows[index].Get("id")
		}
	}
	return float64(0)
}

// Selection, privacy, source verification and bookmark publication share the
// conversation owner's existing writer lock and canonical document.
func (a *autonomyRequest) nextChatMessageTool() (any, error) {
	args, ctx := obj(a.q.Get("args")), obj(a.q.Get("context"))
	owner := str(ctx.Get("sessionId"))
	if owner == "" {
		return nil, errors.New("Reading messages requires an active conversation")
	}
	row, err := a.readerSession(owner)
	if err != nil {
		return nil, err
	}
	chat := obj(row.Get("chat"))
	reader := obj(clone(obj(chat.Get("state")).Get("reader")))
	target := args.Get("session_id")
	if target == nil {
		target = reader.Get("sessionId")
	}
	if target == nil {
		target = owner
	}
	if !isString(target) || j.Trim(str(target)) == "" {
		return nil, errors.New("session_id must be a conversation ID")
	}
	if args.Has("restart") {
		if _, ok := args.Get("restart").(bool); !ok {
			return nil, errors.New("restart must be boolean")
		}
	}
	for _, key := range args.Keys() {
		if key != "session_id" && key != "restart" {
			return nil, errors.New("Use next_chat_message() to continue, or restart=true to start over")
		}
	}
	selected, err := a.readerSession(str(target))
	if err != nil {
		return nil, err
	}
	replay := truth(ctx.Get("invocationId")) && reader.Get("invocation") == ctx.Get("invocationId") && reader.Get("sessionId") == target
	if !replay && args.Get("restart") == true || reader.Get("sessionId") != target {
		reader = nil
	}
	rows := readerRows(obj(selected.Get("chat")))
	if reader == nil {
		sources := []any{}
		for _, row := range rows {
			sources = append(sources, New("id", row.Get("id"), "hash", autonomyHash(readerText(row))))
		}
		reader = New("version", float64(1), "sessionId", target, "requestId", readerRequest(chat), "messages", sources, "index", float64(0), "offset", float64(0))
	}
	if !ValidReader(reader) || reader.Get("sessionId") != target {
		return nil, errors.New("Conversation bookmark is unreadable; restart this reader")
	}
	position := reader.Copy()
	if replay && truth(reader.Get("previous")) {
		position = obj(reader.Get("previous"))
	}
	position = New("index", position.Get("index"), "offset", position.Get("offset"))
	save := func() error {
		reader.Set("previous", position)
		if ctx.Has("invocationId") {
			reader.Set("invocation", ctx.Get("invocationId"))
		} else {
			reader.Del("invocation")
		}
		updated := obj(clone(chat))
		updated.Ensure("state").Set("reader", reader)
		return a.toolResultSave(str(a.q.Get("directory")), row, updated)
	}
	sources := arr(reader.Get("messages"))
	index, offset := num(position.Get("index")), num(position.Get("offset"))
	if index >= float64(len(sources)) {
		reader.Set("finished", true)
		return New("ok", true, "text", "End of the selected user messages. Reading alone does not verify their memories.", "data", New("done", true)), save()
	}
	source := obj(sources[int(index)])
	var chosen *Object
	for _, row := range rows {
		if row.Get("id") == source.Get("id") {
			chosen = row
			break
		}
	}
	original := readerText(chosen)
	if chosen == nil || autonomyHash(original) != source.Get("hash") {
		return nil, errors.New("This original message changed or was removed. Restart the reader to select the current conversation")
	}
	start := 0
	for point := float64(0); point < offset && start < len(original); point++ {
		_, size := wtfRune(original[start:])
		start += size
	}
	budget := float64(12000)
	if ctx.Get("maxResultBytes") != nil {
		budget = num(ctx.Get("maxResultBytes"))
	}
	page := PreviewText(original[start:], math.Max(512, budget-2048))
	end := offset + float64(characterCount(page))
	more := end < float64(characterCount(original))
	if !replay {
		reader.Set("requestId", readerRequest(chat))
		reader.Set("previous", position)
		reader.Set("index", index+1)
		reader.Set("offset", float64(0))
		if more {
			reader.Set("index", index)
			reader.Set("offset", end)
		}
		reader.Set("lastRead", chosen.Get("id"))
		if err := save(); err != nil {
			return nil, err
		}
	}
	continued := ""
	if offset != 0 {
		continued = " (continued)"
	}
	data := New("session_id", target, "message_id", chosen.Get("id"), "attachments", AttachmentReferences(obj(chosen.Get("content"))), "instruction", "Check this message before requesting the next one.")
	if more {
		data.Set("continued", true)
		data.Set("instruction", "Call next_chat_message again for the rest of this message.")
	}
	return New("ok", true, "text", fmt.Sprintf("Original user message #%s%s:\n%s", j.String(chosen.Get("id")), continued, page), "data", data), nil
}

func (a *autonomyRequest) readerSourceTool() (any, error) {
	id := str(obj(a.q.Get("context")).Get("sessionId"))
	row, err := a.stateRead(str(a.q.Get("directory")), id)
	if err != nil {
		return nil, err
	}
	chat := obj(row.Get("chat"))
	reader := obj(obj(chat.Get("state")).Get("reader"))
	if !ValidReader(reader) || truth(reader.Get("finished")) || !truth(reader.Get("lastRead")) || readerRequest(chat) != reader.Get("requestId") {
		return nil, nil
	}
	selected, err := a.readerSession(str(reader.Get("sessionId")))
	if err != nil {
		return nil, err
	}
	for _, source := range arr(reader.Get("messages")) {
		if obj(source).Get("id") == reader.Get("lastRead") {
			for _, row := range readerRows(obj(selected.Get("chat"))) {
				if row.Get("id") == reader.Get("lastRead") && autonomyHash(readerText(row)) == obj(source).Get("hash") {
					return New("session_id", reader.Get("sessionId"), "message_id", reader.Get("lastRead")), nil
				}
			}
			break
		}
	}
	return nil, errors.New("The selected original changed after reading; read it again before saving a memory")
}
