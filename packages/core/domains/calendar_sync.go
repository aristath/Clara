package domains

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"sync"
	"time"

	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
)

// The application loop composes the existing reconciliation engine and retained
// MCP pool. Link files, conflict decisions and pending writes stay in calendar/sync.
type calendarSyncService struct {
	h        *Handler
	mu       sync.Mutex
	status   *j.Object
	active   chan struct{}
	cancel   context.CancelFunc
	stop     context.CancelFunc
	done     chan struct{}
	quiesced bool
}

func (h *Handler) calendarService() *calendarSyncService {
	h.calendarSyncMu.Lock()
	defer h.calendarSyncMu.Unlock()
	if h.calendarSync == nil {
		h.calendarSync = &calendarSyncService{h: h, status: j.New("running", false, "lastAttemptAt", nil, "lastSuccessAt", nil, "errors", []any{}, "calendars", []any{})}
	}
	return h.calendarSync
}

func (s *calendarSyncService) Status() *j.Object {
	s.mu.Lock()
	defer s.mu.Unlock()
	return objectValue(j.Clone(s.status))
}

func (s *calendarSyncService) Run(ctx context.Context) (*j.Object, error) {
	if err := s.h.restoreObservations(ctx); err != nil {
		return nil, err
	}
	s.mu.Lock()
	if s.quiesced {
		s.mu.Unlock()
		return nil, failure{503, "Calendar synchronization is paused while accepted work drains"}
	}
	active := s.active
	if active == nil {
		work, cancel := context.WithCancel(s.h.done)
		s.active, s.cancel = make(chan struct{}), cancel
		active = s.active
		s.status.Merge(j.New("running", true, "lastAttemptAt", float64(time.Now().UnixMilli())))
		go func() {
			problems := s.synchronize(work)
			s.mu.Lock()
			s.status.Merge(j.New("errors", problems, "running", false))
			s.mu.Unlock()
			if err := s.h.rememberObservations(work); err != nil && work.Err() == nil {
				s.mu.Lock()
				s.status.Set("errors", append(problems, err.Error()))
				s.mu.Unlock()
			}
			cancel()
			s.mu.Lock()
			s.active = nil
			close(active)
			s.mu.Unlock()
		}()
	}
	s.mu.Unlock()
	select {
	case <-active:
		return s.Status(), nil
	case <-ctx.Done():
		// A disconnected observer does not own an accepted synchronization pass.
		return nil, context.Cause(ctx)
	}
}

func (h *Handler) StartCalendarSync() {
	s := h.calendarService()
	s.mu.Lock()
	defer s.mu.Unlock()
	if h.servicesStopped.Load() || h.done.Err() != nil {
		return
	}
	s.quiesced = false
	if s.done != nil {
		return
	}
	ctx, stop := context.WithCancel(h.done)
	s.stop, s.done = stop, make(chan struct{})
	done := s.done
	go func() {
		defer close(done)
		for ctx.Err() == nil {
			_, _ = s.Run(ctx)
			delay := time.Minute
			if config, err := s.query("config", nil); err == nil && objectValue(config) != nil {
				delay = time.Duration(contextNumber(objectValue(config).Get("intervalMs"))) * time.Millisecond
			}
			timer := time.NewTimer(delay)
			select {
			case <-ctx.Done():
				timer.Stop()
			case <-timer.C:
			}
		}
	}()
}

func (h *Handler) stopCalendarSync() {
	h.calendarSyncMu.Lock()
	s := h.calendarSync
	h.calendarSyncMu.Unlock()
	if s == nil {
		return
	}
	s.mu.Lock()
	s.quiesced = true
	if s.stop != nil {
		s.stop()
	}
	if s.cancel != nil {
		s.cancel()
	}
	done, active := s.done, s.active
	s.mu.Unlock()
	if active != nil {
		<-active
	}
	if done != nil {
		<-done
	}
	s.mu.Lock()
	if s.done == done {
		s.done, s.stop = nil, nil
	}
	s.mu.Unlock()
}

func (h *Handler) observeCalendarSync(guard *j.Object) {
	if guard == nil {
		return
	}
	h.agendaStateMu.Lock()
	defer h.agendaStateMu.Unlock()
	previous := h.calendarSyncGuard
	directories := j.New().Merge(objectValue(guard.Get("directories"))).Merge(objectValue(previous.Get("directories")))
	files := append([]any{}, values(previous.Get("files"))...)
	for _, path := range values(guard.Get("files")) {
		if !slices.ContainsFunc(files, func(previous any) bool { return stringValue(previous) == stringValue(path) }) {
			files = append(files, path)
		}
	}
	h.calendarSyncGuard = j.New("directories", directories, "files", files)
	if status := objectValue(guard.Get("status")); status != nil {
		s := h.calendarService()
		s.mu.Lock()
		if s.active == nil && s.status.Get("lastAttemptAt") == nil {
			s.status = objectValue(j.Clone(status)).Merge(j.New("running", false))
		}
		s.mu.Unlock()
	}
}

func (s *calendarSyncService) query(op string, fields *j.Object) (any, error) {
	h := s.h
	h.agendaStateMu.Lock()
	guard := j.Clone(h.calendarSyncGuard)
	h.agendaStateMu.Unlock()
	q := j.New("directory", filepath.Join(h.root, "shared/events"), "syncDirectory", filepath.Join(h.root, "shared/calendar-sync"), "guard", guard)
	q.Merge(fields)
	if item := objectValue(q.Get("item")); item != nil {
		q.Set("guard", objectValue(q.Get("guard")).Copy().Merge(j.New("files", objectValue(item.Get("guard")).Get("files"))))
	}
	value, err := h.agendaRun("calendar-sync", op, q)
	if err != nil {
		return nil, err
	}
	reply := objectValue(value)
	if op != "config" {
		h.observeCalendarSync(objectValue(reply.Get("guard")))
		if item := objectValue(q.Get("item")); item != nil {
			item.Set("guard", reply.Get("guard"))
		}
		if err := h.rememberObservations(h.done); err != nil {
			return nil, err
		}
	}
	if reply.Get("changed") == true {
		h.agendaChanged(h.done, h.defaultUser)
	}
	if message := stringValue(reply.Get("error")); message != "" {
		return nil, errors.New(message)
	}
	return reply.Get("result"), nil
}

func (s *calendarSyncService) synchronize(ctx context.Context) []any {
	if err := s.h.rememberObservations(ctx); err != nil {
		return []any{err.Error()}
	}
	config, err := s.query("config", nil)
	if err != nil {
		return []any{err.Error()}
	}
	calendars := values(objectValue(config).Get("calendars"))
	if calendars == nil {
		calendars = []any{}
	}
	s.mu.Lock()
	s.status.Set("calendars", j.Clone(calendars))
	s.mu.Unlock()
	if config == nil {
		return []any{}
	}
	configuration := objectValue(config)
	settings := s.h.setting(s.h.defaultUser, "load-device", nil)
	if settings.Get("error") != nil {
		return []any{j.String(settings.Get("error"))}
	}
	servers := objectValue(settings.Get("result")).Get("mcpServers")
	name := stringValue(configuration.Get("server"))
	found := false
	for _, server := range values(servers) {
		found = found || objectValue(server).Get("name") == name
	}
	if !found {
		return []any{fmt.Sprintf("Calendar MCP server %s is not configured", name)}
	}
	lease := "consumer/" + storage.WriterIdentity(os.Getpid()) + "/calendar-sync:" + uuid()
	if _, err := s.h.chatMCP(ctx, s.h.defaultUser, "acquire", j.New("id", lease, "configs", servers)); err != nil {
		return []any{err.Error()}
	}
	defer func() { _, _ = s.h.chatMCP(s.h.done, s.h.defaultUser, "release", j.New("id", lease)) }()
	value, err := s.h.chatMCP(ctx, s.h.defaultUser, "ensure", j.New("id", lease, "name", name, "wait", false))
	if err != nil {
		return []any{err.Error()}
	}
	handle := objectValue(value)
	if handle == nil {
		return []any{"Evolution MCP server is unavailable"}
	}
	for _, required := range []string{"calendar_sync_snapshot", "calendar_sync_write"} {
		found := false
		for _, tool := range values(handle.Get("tools")) {
			found = found || objectValue(tool).Get("name") == required
		}
		if !found {
			return []any{fmt.Sprintf("Evolution is missing %s; run scripts/evolution-calendar-mcp.py with the EDS Python interpreter", required)}
		}
	}
	call := func(name string, args *j.Object) (any, error) {
		transport := ctx
		if name == "calendar_sync_write" {
			// Stop gates further writes, but an accepted remote mutation must
			// finish and publish its acknowledgement before the pool is drained.
			transport = context.WithoutCancel(ctx)
		}
		value, err := s.h.chatMCP(transport, s.h.defaultUser, "call", j.New("generation", handle.Get("generation"), "name", name, "args", args))
		if err != nil {
			return nil, err
		}
		result := objectValue(value)
		if len(values(result.Get("images"))) > 0 {
			return nil, errors.New("Unexpected Evolution response")
		}
		return j.Decode([]byte(stringValue(result.Get("text"))))
	}
	problems := []any{}
	for _, calendar := range calendars {
		if ctx.Err() != nil {
			break
		}
		row := objectValue(calendar)
		fields := j.New("calendar", row.Get("uid"), "defaultCalendar", configuration.Get("defaultCalendar"))
		snapshot, err := call("calendar_sync_snapshot", j.New("calendar_uid", row.Get("uid")))
		if err != nil {
			problems = append(problems, j.String(row.Get("name"))+": "+err.Error())
			continue
		}
		if ctx.Err() != nil {
			break
		}
		scanned, err := s.query("scan", fields.Copy().Merge(j.New("snapshot", snapshot)))
		if err != nil {
			problems = append(problems, j.String(row.Get("name"))+": "+err.Error())
			continue
		}
		for _, problem := range values(objectValue(scanned).Get("errors")) {
			problems = append(problems, j.String(row.Get("name"))+": "+j.String(problem))
		}
		for _, item := range values(objectValue(scanned).Get("items")) {
			if ctx.Err() != nil {
				break
			}
			current := fields.Copy().Merge(j.New("item", item, "writable", objectValue(snapshot).Get("writable")))
			write, err := s.query("step", current)
			if err == nil && write != nil && ctx.Err() == nil {
				value := objectValue(write)
				response, failure := call("calendar_sync_write", j.New("calendar_uid", row.Get("uid"), "event_uid", objectValue(item).Get("uid"), "expected_version", value.Get("version"), "components", value.Get("components")))
				err = failure
				if err == nil {
					_, err = s.query("ack", current.Copy().Merge(j.New("write", write, "response", response)))
				}
			}
			if err != nil {
				problems = append(problems, fmt.Sprintf("%s / %s: %s", j.String(row.Get("name")), j.String(objectValue(item).Get("uid")), err))
			}
		}
	}
	if len(problems) == 0 && ctx.Err() == nil {
		s.mu.Lock()
		s.status.Set("lastSuccessAt", float64(time.Now().UnixMilli()))
		s.mu.Unlock()
	}
	return problems
}
