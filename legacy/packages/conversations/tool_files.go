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

// Core renders editable argument diagnostics; the owner keeps validation in
// order with privacy, file selection and document projection under one lock.
type toolArgumentError struct{ key, field string }

func (e *toolArgumentError) Error() string { return "Invalid tool argument: " + e.field }
func toolOptionalNumber(args *Object, field string, fallback float64) (float64, error) {
	value := args.Get(field)
	if value == nil || value == "" {
		return fallback, nil
	}
	n, ok := value.(float64)
	if !ok || math.IsNaN(n) || math.IsInf(n, 0) {
		return 0, &toolArgumentError{"finite_number_required", field}
	}
	return n, nil
}

func (a *autonomyRequest) conversationTool() (any, error) {
	args, ctx := obj(a.q.Get("args")), obj(a.q.Get("context"))
	switch a.q.Get("command") {
	case "next_chat_message":
		return a.nextChatMessageTool()
	case "reader-source":
		return a.readerSourceTool()
	}
	if a.q.Get("command") == "read_chat_messages" {
		return a.readChatMessagesTool()
	}
	directory := str(a.q.Get("directory"))
	switch a.q.Get("command") {
	case "create_chat":
		return a.createChatTool()
	case "chat_write_target":
		return a.toolChatTarget(str(args.Get("path")))
	case "chat_write_file":
		return a.writeChatFileTool()
	case "chat_read_file":
		chosen, err := a.toolChatTarget(str(args.Get("path")))
		if err != nil {
			return nil, err
		}
		raw, err := Raw(directory, str(chosen.Get("id")))
		if err != nil {
			return nil, err
		}
		text := str(raw.Get("text"))
		if args.Has("message_id") {
			if !j.SafeInteger(args.Get("message_id")) {
				return nil, errors.New("message_id must be a message ID")
			}
			text, err = Selected(text, num(args.Get("message_id")))
			if err != nil {
				return nil, err
			}
		}
		offset, err := toolOptionalNumber(args, "offset", 0)
		if err != nil {
			return nil, err
		}
		maximum, err := toolOptionalNumber(args, "max_chars", 16000)
		if err != nil {
			return nil, err
		}
		budget := float64(12000)
		if ctx.Get("maxResultBytes") != nil {
			budget = num(ctx.Get("maxResultBytes"))
		}
		page, err := FilePage(text, offset, maximum, budget)
		if err != nil {
			return nil, err
		}
		data := chosen.Without("id")
		data.Set("sha256", raw.Get("sha256"))
		for _, field := range []string{"offset", "endOffset", "totalCharacters", "nextOffset"} {
			data.Set(field, page.Get(field))
		}
		return New("ok", true, "text", page.Get("text"), "data", data), nil
	case "chat_list_files":
		chats, err := a.toolChatDocuments()
		if err != nil {
			return nil, err
		}
		result := []any{}
		for _, chat := range chats {
			metadata := obj(chat.Get("metadata"))
			chosen, err := a.toolChatTarget(str(metadata.Get("id")) + ".md")
			locked := err != nil
			title := metadata.Get("name")
			if locked {
				title = privacyMasked(New("id", metadata.Get("id"), "name", title))
			}
			path, err := Path(directory, str(metadata.Get("id")))
			if err != nil {
				return nil, err
			}
			relative, err := filepath.Rel(directory, path)
			if err != nil {
				return nil, err
			}
			if !locked {
				relative = str(chosen.Get("path"))
			}
			result = append(result, New("path", relative, "title", title, "archived", metadata.Get("archived_at") != nil, "locked", locked))
		}
		return New("ok", true, "text", string(Encode(result))), nil
	case "chat_search_files":
		limit, err := toolOptionalNumber(args, "limit", 20)
		if err != nil {
			return nil, err
		}
		if !j.SafeInteger(limit) || limit < 1 || limit > 50 {
			return nil, errors.New("Invalid search limit")
		}
		names := []string{}
		if path, ok := args.Get("path").(string); ok {
			names = append(names, path)
		} else {
			chats, err := a.toolChatDocuments()
			if err != nil {
				return nil, err
			}
			for _, chat := range chats {
				names = append(names, str(obj(chat.Get("metadata")).Get("id"))+".md")
			}
		}
		matches := []any{}
		for _, name := range names {
			chosen, err := a.toolChatTarget(name)
			if err != nil {
				if args.Has("path") {
					return nil, err
				}
				continue
			}
			raw, err := Raw(directory, str(chosen.Get("id")))
			if err != nil {
				return nil, err
			}
			for _, value := range FileSearch(str(raw.Get("text")), str(args.Get("query")), int(limit)-len(matches)) {
				matches = append(matches, New("path", chosen.Get("path")).Merge(obj(value)))
			}
			if len(matches) >= int(limit) {
				break
			}
		}
		return New("ok", true, "text", string(Encode(matches)), "data", New("count", len(matches))), nil
	}
	return nil, fmt.Errorf("Unknown conversation tool %s", str(a.q.Get("command")))
}

func (a *autonomyRequest) toolChatTarget(path string) (*Object, error) {
	directory, err := filepath.Abs(str(a.q.Get("directory")))
	if err != nil {
		return nil, err
	}
	absolute := j.UTF8(path)
	if !filepath.IsAbs(absolute) {
		absolute = filepath.Join(directory, absolute)
	}
	inside, err := filepath.Rel(directory, absolute)
	if err != nil {
		return nil, err
	}
	if inside == "." || filepath.IsAbs(inside) || strings.HasPrefix(inside, ".."+string(filepath.Separator)) {
		return nil, errors.New("Path must be a chat Markdown file inside your chats folder")
	}
	parts := strings.Split(inside, string(filepath.Separator))
	if !(len(parts) == 1 || len(parts) == 2 && (parts[0] == "archived" || parts[0] == "workers")) || !strings.HasSuffix(parts[len(parts)-1], ".md") {
		return nil, errors.New("Only chat Markdown files are accessible")
	}
	id := strings.TrimSuffix(parts[len(parts)-1], ".md")
	canonical, err := Path(directory, id)
	if err != nil {
		return nil, err
	}
	session, err := a.storeSession(id)
	if err != nil {
		return nil, err
	}
	if session == nil {
		return nil, errors.New("Conversation not found")
	}
	locked, err := a.privacyLocked(privacyRow(session), str(a.q.Get("userId")), directory, arr(a.q.Get("unlocked")))
	if err != nil {
		return nil, err
	}
	if locked {
		return nil, errors.New("Session is locked")
	}
	if !truth(session.Get("history_error")) {
		if _, err := a.stateRead(directory, id); err != nil {
			return nil, err
		}
	}
	relative, err := filepath.Rel(directory, canonical)
	if err != nil {
		return nil, err
	}
	result := New("id", id, "path", relative)
	if truth(session.Get("history_error")) {
		result.Set("history_error", session.Get("history_error"))
	}
	return result, nil
}

func (a *autonomyRequest) toolChatDocuments() ([]*Object, error) {
	directory := str(a.q.Get("directory"))
	if err := a.chatDirectories(directory); err != nil {
		return nil, err
	}
	files, err := Files(directory)
	if err != nil {
		return nil, stateStorage(err)
	}
	result := []*Object{}
	for _, value := range files {
		row, err := a.stateRead(directory, str(obj(value).Get("id")))
		if err != nil || row == nil {
			continue
		}
		result = append(result, obj(row.Get("chat")))
	}
	// FileChatStore's document listing sorts logical IDs with localeCompare.
	// Healthy IDs use the canonical ASCII ID alphabet; share the application's
	// existing English collation rather than filesystem byte order.
	order := collate.New(language.English)
	sort.SliceStable(result, func(i, k int) bool {
		return order.CompareString(str(obj(result[i].Get("metadata")).Get("id")), str(obj(result[k].Get("metadata")).Get("id"))) < 0
	})
	return result, nil
}
