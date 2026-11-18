package domains

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	j "github.com/aristath/go-storage/jsonvalue"
)

type calendarPeer struct {
	mu       sync.Mutex
	items    map[string]any
	calls    []*j.Object
	holdKind string
	hold     chan struct{}
	accepted chan struct{}
}

func nativeCalendarFixture(t *testing.T) (*Handler, *calendarPeer, func(any)) {
	t.Helper()
	peer := &calendarPeer{items: map[string]any{}}
	endpoint := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.URL.Path == "/tools" {
			_, _ = w.Write(j.Encode(j.New("tools", []any{
				j.New("name", "calendar_sync_snapshot", "inputSchema", j.New("type", "object")),
				j.New("name", "calendar_sync_write", "inputSchema", j.New("type", "object")),
			})))
			return
		}
		var request json.RawMessage
		if err := json.NewDecoder(r.Body).Decode(&request); err != nil {
			t.Error(err)
			w.WriteHeader(400)
			return
		}
		value, err := j.Decode(request)
		if err != nil {
			t.Error(err)
			return
		}
		call := objectValue(value)
		peer.mu.Lock()
		peer.calls = append(peer.calls, call)
		hold, accepted, holdKind := peer.hold, peer.accepted, peer.holdKind
		peer.mu.Unlock()
		if hold != nil && (holdKind == "" || call.Get("name") == holdKind) {
			select {
			case accepted <- struct{}{}:
			default:
			}
			<-hold
		}
		peer.mu.Lock()
		defer peer.mu.Unlock()
		args := objectValue(call.Get("arguments"))
		var result *j.Object
		if call.Get("name") == "calendar_sync_snapshot" {
			events := []any{}
			for uid, components := range peer.items {
				events = append(events, j.New("uid", uid, "version", "v1", "components", components))
			}
			result = j.New("writable", true, "events", events)
		} else {
			uid := stringValue(args.Get("event_uid"))
			if len(values(args.Get("components"))) == 0 {
				delete(peer.items, uid)
			} else {
				peer.items[uid] = j.Clone(args.Get("components"))
			}
			result = j.New("version", "v1", "components", args.Get("components"))
		}
		_, _ = w.Write(j.Encode(j.New("content", []any{j.New("type", "text", "text", string(j.Encode(result)))})))
	}))
	t.Cleanup(endpoint.Close)
	root, app := t.TempDir(), t.TempDir()
	for _, directory := range []string{filepath.Join(app, "data"), filepath.Join(root, "shared")} {
		if err := os.MkdirAll(directory, 0700); err != nil {
			t.Fatal(err)
		}
	}
	config := filepath.Join(app, "data/calendar.json")
	configure := func(sync any) {
		t.Helper()
		if err := os.WriteFile(config, j.Encode(j.New("timeZone", "Europe/Athens", "maxRequestBytes", 268435456, "maxResponseBytes", 134217728, "pageSize", 1000, "sync", sync)), 0600); err != nil {
			t.Fatal(err)
		}
	}
	configure(j.New("server", "evolution", "intervalMs", 60000, "calendars", []any{j.New("uid", "main", "name", "Main")}, "defaultCalendar", "main"))
	configs := []any{j.New("name", "evolution", "transport", "http-adapter", "url", endpoint.URL)}
	if err := os.WriteFile(filepath.Join(root, "shared/settings.json"), j.Encode(j.New("mcpServers", configs)), 0600); err != nil {
		t.Fatal(err)
	}
	provider := NewExecutionProvider(root, nil)
	t.Cleanup(func() {
		if err := provider.Close(context.Background()); err != nil {
			t.Error(err)
		}
	})
	for _, request := range []*j.Object{j.New("op", "acquire", "id", "fixture", "configs", configs), j.New("op", "initial", "id", "fixture")} {
		reply, err := physicalMCPQuery(t.Context(), provider.mcp, request)
		if err != nil || reply.Get("error") != nil {
			t.Fatal("controlled calendar peer unavailable", err, string(j.Encode(reply)))
		}
	}
	h := New(root, app, "user-1", func(ctx context.Context, action, user string, args any) (any, error) {
		if action == "agendaChanged" {
			return nil, nil
		}
		return provider.Call(ctx, action, user, args)
	})
	t.Cleanup(func() { h.stopCalendarSync(); h.Close() })
	return h, peer, configure
}

// These assertions port the unchanged TS service contract through the real Go
// event owner, retained MCP pool and controlled HTTP peer rather than Node mocks.
func TestNativeCalendarSyncExportsOnceAndKeepsCanonicalStatus(t *testing.T) {
	h, peer, _ := nativeCalendarFixture(t)
	if _, err := h.agendaRun("events", "create", j.New("input", j.New("title", "Lunch", "at", "2026-10-29T12:00", "duration", "PT1H"))); err != nil {
		t.Fatal(err)
	}
	service := h.calendarService()
	for range 2 {
		status, err := service.Run(t.Context())
		if err != nil || status.Get("running") != false || !j.DeepEqual(status.Get("errors"), []any{}) || !j.SafeInteger(status.Get("lastSuccessAt")) || !j.DeepEqual(status.Get("calendars"), []any{j.New("uid", "main", "name", "Main")}) {
			t.Fatal("native calendar status differs", err, string(j.Encode(status)))
		}
	}
	peer.mu.Lock()
	defer peer.mu.Unlock()
	if len(peer.calls) != 3 || peer.calls[0].Get("name") != "calendar_sync_snapshot" || peer.calls[1].Get("name") != "calendar_sync_write" || peer.calls[2].Get("name") != "calendar_sync_snapshot" {
		t.Fatal("native pass changed order or repeated a confirmed write", string(j.Encode(peer.calls)))
	}
	write := objectValue(peer.calls[1].Get("arguments"))
	components := values(write.Get("components"))
	if write.Get("calendar_uid") != "main" || write.Get("expected_version") != nil || !strings.HasPrefix(stringValue(write.Get("event_uid")), "clara-1-") || len(components) != 1 || !strings.Contains(j.String(components[0]), "SUMMARY:Lunch") {
		t.Fatal("native calendar write differs", string(j.Encode(write)))
	}
}

func TestNativeCalendarSyncDisabledAndInvalidConfigurationCannotOpenEventStorage(t *testing.T) {
	h, peer, configure := nativeCalendarFixture(t)
	service := h.calendarService()
	for _, test := range []struct {
		config any
		errors []any
	}{
		{nil, []any{}},
		{j.New("server", "evolution", "intervalMs", 60000, "calendars", []any{j.New("uid", "main", "name", "Main")}, "defaultCalendar", "missing"), []any{"Invalid calendar sync configuration"}},
	} {
		configure(test.config)
		status, err := service.Run(t.Context())
		if err != nil || !j.DeepEqual(status.Get("errors"), test.errors) || !j.DeepEqual(status.Get("calendars"), []any{}) {
			t.Fatal(err, string(j.Encode(status)))
		}
	}
	peer.mu.Lock()
	defer peer.mu.Unlock()
	if len(peer.calls) != 0 {
		t.Fatal("disabled/invalid config called a remote tool")
	}
	if _, err := os.Stat(filepath.Join(h.root, "shared/events/initialized")); !os.IsNotExist(err) {
		t.Fatal("disabled sync initialized event storage", err)
	}
}

func TestNativeCalendarSyncCoalescesObserversAndDiscardsCancelledSnapshot(t *testing.T) {
	h, peer, _ := nativeCalendarFixture(t)
	peer.hold, peer.accepted = make(chan struct{}), make(chan struct{}, 1)
	defer close(peer.hold)
	service := h.calendarService()
	results := make(chan error, 2)
	go func() { _, err := service.Run(t.Context()); results <- err }()
	select {
	case <-peer.accepted:
	case <-time.After(5 * time.Second):
		t.Fatal("snapshot was not admitted")
	}
	observer, cancel := context.WithCancel(t.Context())
	go func() { _, err := service.Run(observer); results <- err }()
	cancel()
	if err := <-results; err != context.Canceled || service.Status().Get("running") != true {
		t.Fatal("observer cancellation stopped the shared synchronization", err)
	}
	h.stopCalendarSync()
	if err := <-results; err != nil || service.Status().Get("running") != false {
		t.Fatal("cancelled snapshot did not settle", err)
	}
	peer.mu.Lock()
	defer peer.mu.Unlock()
	if len(peer.calls) != 1 {
		t.Fatal("coalesced snapshot was repeated")
	}
	if _, err := os.Stat(filepath.Join(h.root, "shared/events/initialized")); !os.IsNotExist(err) {
		t.Fatal("cancelled snapshot reached the store", err)
	}
}

func TestNativeCalendarSyncGuardAndStatusSurviveCoreReplacement(t *testing.T) {
	h, _, _ := nativeCalendarFixture(t)
	if _, err := h.agendaRun("events", "create", j.New("input", j.New("title", "Original", "at", "2026-10-29T12:00"))); err != nil {
		t.Fatal(err)
	}
	previous, err := h.calendarService().Run(t.Context())
	if err != nil || len(values(previous.Get("errors"))) != 0 {
		t.Fatal(err, string(j.Encode(previous)))
	}
	// Older callers can carry a stale checkpoint. Its replacement identity
	// cannot erase the directory this owner has already positively observed.
	root := filepath.Join(h.root, "shared/calendar-sync")
	original := objectValue(h.calendarSyncGuard.Get("directories")).Get(root)
	if original == nil {
		t.Fatal("sync pass did not establish its directory identity")
	}
	h.observeCalendarSync(j.New("directories", j.New(root, "replacement"), "files", []any{}))
	if objectValue(h.calendarSyncGuard.Get("directories")).Get(root) != original {
		t.Fatal("stale caller replaced an established calendar directory identity")
	}
	observed, observeErr := h.effect(t.Context(), "domainObservations", h.defaultUser, nil)
	if observeErr != nil || objectValue(objectValue(observed).Get("agenda")).Get("calendarSync") == nil {
		t.Fatal("calendar checkpoint was not retained", observeErr, string(j.Encode(objectValue(observed).Get("agenda"))))
	}
	h.Close()
	saved := filepath.Join(h.root, "shared/calendar-sync-original")
	if err := os.Rename(filepath.Join(h.root, "shared/calendar-sync"), saved); err != nil {
		t.Fatal(err)
	}
	replacement := New(h.root, h.appRoot, h.defaultUser, h.effect)
	t.Cleanup(replacement.Close)
	if err := replacement.restoreObservations(t.Context()); err != nil {
		t.Fatal(err)
	}
	if replacement.calendarSyncGuard == nil || len(values(replacement.calendarSyncGuard.Get("files"))) == 0 {
		t.Fatal("replacement did not restore known sync files", string(j.Encode(replacement.agendaCheckpoint())), string(j.Encode(observed)))
	}
	status, err := replacement.calendarService().Run(t.Context())
	if err != nil || len(values(status.Get("errors"))) == 0 || status.Get("lastSuccessAt") != previous.Get("lastSuccessAt") {
		t.Fatal("owner replacement forgot known storage or status", err, string(j.Encode(status)))
	}
	if _, err := os.Stat(filepath.Join(h.root, "shared/calendar-sync")); !os.IsNotExist(err) {
		t.Fatal("missing established sync store became a fresh store", err)
	}
	if info, err := os.Stat(saved); err != nil || !info.IsDir() {
		t.Fatal("known source was not preserved", err)
	}
}

func TestNativeCalendarSyncStopDrainsAnAcceptedWriteAndDoesNotRepeatIt(t *testing.T) {
	h, peer, _ := nativeCalendarFixture(t)
	peer.holdKind, peer.hold, peer.accepted = "calendar_sync_write", make(chan struct{}), make(chan struct{}, 1)
	var release sync.Once
	defer func() { release.Do(func() { close(peer.hold) }) }()
	if _, err := h.agendaRun("events", "create", j.New("input", j.New("title", "Retain accepted write", "at", "2026-10-29T12:00"))); err != nil {
		t.Fatal(err)
	}
	service := h.calendarService()
	finished := make(chan error, 1)
	go func() { _, err := service.Run(t.Context()); finished <- err }()
	select {
	case <-peer.accepted:
	case <-time.After(5 * time.Second):
		t.Fatal("original calendar mutation was not accepted")
	}
	stopped := make(chan struct{})
	go func() {
		reply := h.privateDomainCall(t.Context(), j.New("domain", "execution-host", "command", "quiesce-background"))
		if reply.Get("result") != true {
			t.Error("native release drain failed", string(j.Encode(reply)))
		}
		close(stopped)
	}()
	select {
	case <-stopped:
		t.Fatal("shutdown abandoned an accepted remote calendar write")
	case <-time.After(20 * time.Millisecond):
	}
	release.Do(func() { close(peer.hold) })
	select {
	case <-stopped:
	case <-time.After(5 * time.Second):
		t.Fatal("accepted calendar write did not drain")
	}
	if err := <-finished; err != nil {
		t.Fatal(err)
	}
	if _, err := service.Run(t.Context()); err == nil {
		t.Fatal("quiesced calendar admitted another pass before its owner resumed")
	}
	h.StartCalendarSync()
	if status, err := service.Run(t.Context()); err != nil || len(values(status.Get("errors"))) != 0 {
		t.Fatal("calendar did not resume after drain", err, string(j.Encode(status)))
	}
	peer.mu.Lock()
	defer peer.mu.Unlock()
	writes := 0
	for _, call := range peer.calls {
		if call.Get("name") == "calendar_sync_write" {
			writes++
		}
	}
	if writes != 1 || len(peer.items) != 1 {
		t.Fatal("drain/restart repeated or lost an accepted calendar write", writes, len(peer.items))
	}
}
