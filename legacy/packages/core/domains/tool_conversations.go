package domains

import (
	"fmt"
	"math"
	"math/big"
	"strconv"
	"strings"
	"time"

	j "github.com/aristath/go-storage/jsonvalue"
)

func (h *Handler) conversationTool(user string, input *j.Object) *j.Object {
	args := objectValue(input.Get("args"))
	ctx := objectValue(input.Get("context"))
	fields := j.New("directory", input.Get("directory"), "userId", user)
	switch input.Get("op") {
	case "next_chat_message", "reader-source":
		return h.conversationToolCall(fields.Merge(j.New("command", input.Get("op"), "args", args, "context", ctx)))
	case "conversation_memory_write", "chat_write_file", "create_chat":
		return h.conversationToolWrite(user, input)
	case "search_previous_chats":
		query, err := h.toolString(args, "query", true)
		if err != nil {
			return fileReply(nil, err)
		}
		limit, err := h.toolNumber(args, "limit")
		if err != nil {
			return fileReply(nil, err)
		}
		archived, err := h.toolBoolean(args.Get("include_archived"), "include_archived")
		if err != nil {
			return fileReply(nil, err)
		}
		value, err := h.conversationRead(fields.Copy().Merge(j.New("query", j.Trim(query), "options", j.New("limit", limit, "includeArchived", archived))), "search")
		if err != nil {
			return fileReply(nil, err)
		}
		results := values(value)
		text, err := h.previousChatsText(results, stringValue(input.Get("executionTimeZone")))
		if err != nil {
			return fileReply(nil, err)
		}
		return fileReply(j.New("ok", true, "text", text, "data", j.New("count", len(results), "results", results)), nil)
	case "read_chat_messages":
		archived, err := h.toolBoolean(args.Get("include_archived"), "include_archived")
		if err != nil {
			return fileReply(nil, err)
		}
		return h.conversationToolCall(fields.Merge(j.New("command", input.Get("op"), "args", args, "context", ctx, "includeArchived", archived == true)))
	case "chat_read_file", "chat_list_files", "chat_search_files":
		if input.Get("op") == "chat_read_file" {
			if _, err := h.toolString(args, "path", true); err != nil {
				return fileReply(nil, err)
			}
		}
		if input.Get("op") == "chat_search_files" {
			if _, err := h.toolString(args, "query", true); err != nil {
				return fileReply(nil, err)
			}
		}
		args = args.Copy()
		for _, key := range []string{"offset", "max_chars", "limit"} {
			if args.Has(key) {
				args.Set(key, normalizeToolNumber(args.Get(key)))
			}
		}
		return h.conversationToolCall(fields.Merge(j.New("command", input.Get("op"), "args", args, "context", ctx)))
	case "conversation_memory_read":
		offset, err := h.toolNumber(args, "offset")
		if err != nil {
			return fileReply(nil, err)
		}
		if offset == nil {
			offset = float64(0)
		}
		if n := offset.(float64); !j.SafeInteger(n) || n < 0 {
			return j.New("error", "offset must be a nonnegative integer")
		}
		id := stringValue(ctx.Get("sessionId"))
		if j.Trim(id) == "" {
			return j.New("error", "Conversation memory requires an active chat session")
		}
		fields.Merge(j.New("sessionId", id, "command", "read"))
		content, err := h.conversationState("working-memory", fields)
		if err != nil {
			return fileReply(nil, err)
		}
		budget := float64(12000)
		if ctx.Get("maxResultBytes") != nil {
			budget = contextNumber(ctx.Get("maxResultBytes"))
		}
		value, err := h.conversationState("toolResults", j.New("command", "page", "content", content, "offset", offset, "maximum", 16000, "budget", math.Max(4, budget-1024)))
		if err != nil {
			return fileReply(nil, err)
		}
		page := objectValue(value)
		return j.New("result", j.New("ok", true, "text", page.Get("text"), "data", page.Get("data")))
	}
	return j.New("error", "Unknown conversation tool")
}

func (h *Handler) previousChatsText(results []any, zone string) (string, error) {
	if len(results) == 0 {
		return h.llmString("tool_results.previous_chats.none", nil)
	}
	location, err := time.LoadLocation(zone)
	if err != nil {
		return "", err
	}
	heading, err := h.llmString("tool_results.previous_chats.heading", nil)
	if err != nil {
		return "", err
	}
	parts := []string{heading, ""}
	for index, value := range results {
		result := objectValue(value)
		ms := contextNumber(result.Get("createdAt"))
		if math.IsNaN(ms) || math.IsInf(ms, 0) || math.Abs(ms) > 8.64e15 {
			return "", fmt.Errorf("Cannot format invalid local datetime")
		}
		date := time.UnixMilli(int64(ms)).In(location)
		year := strconv.Itoa(date.Year())
		year = strings.Repeat("0", max(0, 4-len(year))) + year
		local := fmt.Sprintf("%s-%02d-%02d %02d:%02d:%02d", year, date.Month(), date.Day(), date.Hour(), date.Minute(), date.Second())
		text, err := h.llmString("tool_results.previous_chats.item", map[string]any{"index": index + 1, "date": local, "session_name": result.Get("sessionName"), "message_id": result.Get("messageId"), "session_id": result.Get("sessionId"), "score": searchScoreText(contextNumber(result.Get("score"))), "snippet": result.Get("snippet")})
		if err != nil {
			return "", err
		}
		parts = append(parts, "Speaker: "+stringValue(result.Get("role"))+"\n"+text)
	}
	return strings.Join(parts, "\n\n"), nil
}

func searchScoreText(score float64) string {
	// JS toFixed rounds exact halfway fractions up. Search scores are nonnegative
	// ratios; 1/16 is an observable tie that Go's default formatter rounds down.
	scaled := new(big.Rat).SetFloat64(score)
	scaled.Mul(scaled, big.NewRat(1000, 1))
	integer, remainder := new(big.Int), new(big.Int)
	integer.QuoRem(scaled.Num(), scaled.Denom(), remainder)
	if remainder.Lsh(remainder, 1).Cmp(scaled.Denom()) >= 0 {
		integer.Add(integer, big.NewInt(1))
	}
	n := integer.Int64()
	return fmt.Sprintf("%d.%03d", n/1000, n%1000)
}

func (h *Handler) conversationToolCall(fields *j.Object) *j.Object {
	fields = fields.Copy().Merge(j.New("op", "autonomy"))
	if !fields.Has("action") {
		fields.Set("action", "tool-messages")
	}
	raw := h.conversations.Call(fields, nil)
	if raw.Get("error") != nil {
		return raw.Copy()
	}
	transition := objectValue(raw.Get("value"))
	if transition.Get("error") != nil {
		if argument := objectValue(transition.Get("toolError")); argument != nil {
			text, err := h.llmString("tool_errors."+stringValue(argument.Get("key")), map[string]any{"field": argument.Get("field")})
			if err != nil {
				return fileReply(nil, err)
			}
			transition.Set("error", text)
		}
		return transition
	}
	return fileReply(transition.Get("value"), nil)
}
