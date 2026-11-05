// Package agenda composes Clara's calendar and todo owners in one process.
package agenda

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	automations "github.com/aristath/go-automations"
	calendar "github.com/aristath/go-calendar"
	events "github.com/aristath/go-calendar/store"
	calendarsync "github.com/aristath/go-calendar/sync"
	j "github.com/aristath/go-storage/jsonvalue"
	todos "github.com/aristath/go-todos"
)

type Object = map[string]any

func obj(v any) Object    { r, _ := v.(map[string]any); return r }
func arr(v any) []any     { r, _ := v.([]any); return r }
func text(v any) string   { r, _ := v.(string); return r }
func num(v any) float64   { r, _ := v.(float64); return r }
func integer(v any) bool  { return j.SafeInteger(v) }
func encode(v any) []byte { data, _ := j.Marshal(v, false); return data }

type Engine struct {
	Automations  *automations.Engine
	Events       *events.Engine
	Todos        *todos.Engine
	CalendarSync *calendarsync.Engine
	Calculator   string
	mu           sync.Mutex
	pending      map[string]context.CancelFunc
}

func NewEngine(calculator string) *Engine {
	e := &Engine{Events: events.NewEngine(), Todos: todos.NewEngine(), Calculator: calculator, pending: map[string]context.CancelFunc{}}
	e.CalendarSync = calendarsync.NewEngine(e.Events.Run)
	e.Automations = automations.NewEngine()
	e.Automations.Outbox = func(source *j.Object, op string, args *j.Object) (any, error) {
		var q Object
		if err := calendar.Decode(j.Encode(source.Copy().Merge(args)), &q); err != nil {
			return nil, err
		}
		q["op"] = op
		var value any
		var err error
		if source.Get("domain") == "todos" {
			value, err = e.Todos.Run(q)
		} else {
			value, err = e.Events.Run(q)
		}
		if err != nil {
			return nil, err
		}
		return j.Decode(encode(value))
	}
	e.Automations.Todos = func(directory string) ([]any, error) {
		value, err := e.Todos.Run(Object{"op": "query", "directory": directory, "options": Object{"done": false}})
		if err != nil {
			return nil, err
		}
		decoded, err := j.Decode(encode(value))
		if err != nil {
			return nil, err
		}
		return decoded.([]any), nil
	}
	e.Automations.Occurrences = func(ctx context.Context, input *j.Object) (*j.Object, error) {
		var q Object
		if err := calendar.Decode(j.Encode(input), &q); err != nil {
			return nil, err
		}
		events, todos, warnings, err := e.sources(q)
		if err != nil {
			return nil, err
		}
		value, err := e.query(ctx, q, events, todos, warnings)
		if err != nil {
			return nil, err
		}
		decoded, err := j.Decode(encode(value))
		if err != nil {
			return nil, err
		}
		return decoded.(*j.Object), nil
	}
	return e
}
func Reply(value any, err error) []byte { return events.Reply(value, err) }

// Dispatch admits store requests in order, with calculations outside store locks.
func (e *Engine) Dispatch(input []byte) <-chan []byte {
	var q Object
	if err := calendar.Decode(input, &q); err != nil {
		return completed(nil, err)
	}
	if q == nil {
		return completed(nil, errors.New("Expected agenda request"))
	}
	switch text(q["domain"]) {
	case "calendar-sync":
		result := make(chan []byte, 1)
		go func() { result <- Reply(e.CalendarSync.Run(q), nil) }()
		return result
	case "automations":
		return e.Automations.Dispatch(input)
	case "events":
		return e.Events.Dispatch(input)
	case "todos":
		return e.Todos.Dispatch(input)
	case "calendar":
		id := text(q["requestId"])
		if q["op"] == "cancel" {
			e.mu.Lock()
			cancel := e.pending[id]
			e.mu.Unlock()
			if cancel != nil {
				cancel()
			}
			return completed(cancel != nil, nil)
		}
		if q["op"] != "entries" && q["op"] != "occurrences" {
			return completed(nil, errors.New("Unknown calendar operation"))
		}
		ctx, cancel := context.WithCancel(context.Background())
		e.mu.Lock()
		e.pending[id] = cancel
		e.mu.Unlock()
		// Capture both owners before admitting later edits, as the original route did.
		eventItems, todoItems, warnings, err := e.sources(q)
		if err != nil {
			e.mu.Lock()
			delete(e.pending, id)
			e.mu.Unlock()
			cancel()
			return completed(nil, err)
		}
		result := make(chan []byte, 1)
		go func() {
			defer func() { e.mu.Lock(); delete(e.pending, id); e.mu.Unlock(); cancel() }()
			value, err := e.query(ctx, q, eventItems, todoItems, warnings)
			result <- Reply(value, err)
		}()
		return result
	default:
		return completed(nil, errors.New("Unknown agenda domain"))
	}
}
func completed(value any, err error) <-chan []byte {
	c := make(chan []byte, 1)
	c <- Reply(value, err)
	return c
}
func (e *Engine) sources(q Object) ([]any, []any, []any, error) {
	warnings := []any{}
	eventResult, err := e.Events.Run(Object{"op": "queryResult", "directory": q["eventsDirectory"], "handle": q["eventHandle"], "options": Object{"query": q["query"]}, "now": q["now"]})
	eventSnapshot := obj(eventResult)
	if err != nil {
		if q["op"] == "occurrences" {
			return nil, nil, nil, err
		}
		warnings = append(warnings, "Calendar events are temporarily unavailable: "+err.Error())
	} else {
		warnings = append(warnings, arr(eventSnapshot["warnings"])...)
	}
	if q["op"] == "occurrences" {
		return arr(eventSnapshot["items"]), nil, warnings, nil
	}
	todoResult, err := e.Todos.Run(Object{"op": "queryResult", "directory": q["todosDirectory"], "now": q["now"]})
	todoSnapshot := obj(todoResult)
	if err != nil {
		warnings = append(warnings, "Calendar todos are temporarily unavailable: "+err.Error())
	} else {
		warnings = append(warnings, arr(todoSnapshot["warnings"])...)
	}
	return arr(eventSnapshot["items"]), arr(todoSnapshot["items"]), warnings, nil
}

func (e *Engine) query(ctx context.Context, q Object, eventItems, todoItems, warnings []any) (Object, error) {
	sources := append([]any{}, eventItems...)
	dated := []any{}
	for _, value := range todoItems {
		if obj(value)["dueAt"] != nil {
			dated = append(dated, value)
		}
	}
	if query := text(q["query"]); query != "" && len(dated) > 0 {
		matches, err := e.Todos.Run(Object{"op": "matchesMany", "items": dated, "query": query})
		if err != nil {
			return nil, err
		}
		filtered := []any{}
		for i, match := range matches.([]bool) {
			if match {
				filtered = append(filtered, dated[i])
			}
		}
		dated = filtered
	}
	for _, value := range dated {
		todo := obj(value)
		_, hasHour := obj(todo["dueAt"])["hour"]
		sources = append(sources, Object{"kind": "todo", "id": todo["id"], "title": todo["title"], "description": todo["description"], "at": todo["dueAt"], "allDay": !hasHour, "duration": "PT0S", "metadata": todo["metadata"], "recurrence": nil})
	}
	page, err := e.calculate(ctx, q, sources)
	if err != nil {
		return nil, err
	}
	for _, warning := range page.Warnings {
		warnings = append(warnings, warning)
	}
	var next any
	if page.Next != nil {
		next = base64.RawURLEncoding.EncodeToString(encode(page.Next))
	}
	result := Object{"truncated": page.Next != nil, "nextCursor": next}
	if q["op"] == "occurrences" {
		result["occurrences"] = page.Occurrences
	} else {
		result["entries"] = project(page.Occurrences, todoItems)
	}
	if len(warnings) > 0 {
		result["warnings"] = warnings
	}
	return result, nil
}

// Event-only and combined queries share range handling, paging and cancellation.
func (e *Engine) calculate(ctx context.Context, q Object, sources []any) (calendar.Page, error) {
	var page calendar.Page
	config, err := calendar.LoadConfig(text(q["calendarConfig"]))
	if err != nil {
		return page, err
	}
	from, to := q["from"], q["to"]
	if from == nil {
		from = float64(-8640000000000000)
	}
	if to == nil {
		to = float64(8640000000000000)
	}
	for _, v := range []any{from, to} {
		if _, ok := v.(float64); ok && !integer(v) {
			return page, errors.New("range epochs must be safe integers")
		}
	}
	limit := q["limit"]
	if limit == nil {
		limit = float64(config.PageSize)
	}
	if !integer(limit) || num(limit) < 1 {
		return page, errors.New("occurrence limit must be a positive integer")
	}
	var cursor any
	if value := text(q["cursor"]); value != "" {
		// Equivalent Base64 alphabets and optional padding carry the same cursor.
		value = strings.TrimRight(strings.NewReplacer("+", "-", "/", "_").Replace(value), "=")
		b, err := base64.RawURLEncoding.DecodeString(value)
		if err != nil {
			return page, errors.New("invalid occurrence cursor")
		}
		var position Object
		if err = calendar.Decode(b, &position); err != nil || position == nil {
			return page, errors.New("invalid occurrence cursor")
		}
		for _, key := range []string{"startEpochMs", "itemId", "originalStartEpochMs"} {
			if !integer(position[key]) {
				return page, errors.New("invalid occurrence cursor")
			}
		}
		cursor = position
	}
	query := Object{"events": sources, "limit": limit, "cursor": cursor, "descending": q["descending"], "startsOnly": q["startsOnly"], "anchorOnly": q["anchorOnly"]}
	request := Object{"operation": "query", "query": query}
	_, fromNumber := from.(float64)
	_, toNumber := to.(float64)
	if fromNumber && toNumber {
		query["fromMs"] = from
		query["toMs"] = to
	} else {
		for key, v := range (Object{"from": from, "to": to}) {
			if n, ok := v.(float64); ok {
				request[key] = time.UnixMilli(int64(n)).UTC().Format("2006-01-02T15:04:05.000Z")
			} else {
				request[key] = v
			}
		}
	}
	input := encode(request)
	if int64(len(input)) > config.MaxRequestBytes {
		return page, errors.New("Calendar request exceeds configured byte safeguard")
	}
	// The upstream iterator cannot interrupt every search step. A separate child
	// keeps cancellation effective without terminating either owning store.
	command := exec.CommandContext(ctx, e.Calculator, text(q["calendarConfig"]))
	command.Stdin = bytes.NewReader(input)
	var diagnostic bytes.Buffer
	command.Stderr = &diagnostic
	output, err := command.Output()
	if ctx.Err() != nil {
		return page, errors.New("Calendar operation cancelled")
	}
	if err != nil {
		var message struct{ Error string }
		if json.Unmarshal(diagnostic.Bytes(), &message) == nil && message.Error != "" {
			return page, errors.New(message.Error)
		}
		if diagnostic.Len() > 0 {
			return page, errors.New(diagnostic.String())
		}
		return page, err
	}
	if int64(len(output)) > config.MaxResponseBytes {
		return page, errors.New("Calendar response exceeds configured byte safeguard")
	}
	if err = calendar.Decode(output, &page); err != nil {
		return page, err
	}
	return page, nil
}

func project(rows []calendar.Occurrence, todos []any) []any {
	byID := map[float64]Object{}
	for _, value := range todos {
		todo := obj(value)
		byID[num(todo["id"])] = todo
	}
	entries := []any{}
	for _, row := range rows {
		var todo Object
		if row.Kind == "todo" {
			todo = byID[float64(row.ItemID)]
		}
		kind := "event"
		id := "event:" + strconv.FormatInt(row.ItemID, 10)
		if todo != nil {
			kind = "todo"
			id = "todo:" + strconv.FormatInt(row.ItemID, 10)
		} else if row.Recurring {
			id = id + ":" + strconv.FormatInt(row.OriginalStart, 10)
		}
		blocked := false
		if todo != nil && todo["done"] != true {
			for _, id := range arr(todo["dependencyIds"]) {
				if byID[num(id)]["done"] != true {
					blocked = true
					break
				}
			}
		}
		priority := any(nil)
		tags := any([]any{})
		done := false
		if todo != nil {
			priority = todo["priority"]
			if todo["tags"] != nil {
				tags = todo["tags"]
			}
			done = todo["done"] == true
		}
		entry := Object{"id": id, "kind": kind, "sourceId": row.ItemID, "title": row.Title, "description": row.Description, "allDay": row.AllDay, "at": row.At, "endAt": row.EndAt, "startEpochMs": row.Start, "endEpochMs": row.End, "originalStartEpochMs": row.OriginalStart, "duration": row.Duration, "metadata": row.Metadata, "recurrence": row.Recurrence, "recurring": row.Recurring, "done": done, "blocked": blocked, "priority": priority, "tags": tags}
		if todo == nil {
			entry["seriesAt"] = row.SeriesAt
			entry["isException"] = row.IsException
		}
		entries = append(entries, entry)
	}
	return entries
}

// SiblingCalculator locates the calculation executable built with the owner.
func SiblingCalculator() string {
	path, err := os.Executable()
	if err != nil {
		return ".bin/calendar"
	}
	return filepath.Join(filepath.Dir(path), "calendar")
}
