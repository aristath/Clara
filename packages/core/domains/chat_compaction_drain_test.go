package domains

import (
	"context"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestCompactorDrainFinishesAcceptedSummaryWithoutStartingAnotherModel(t *testing.T) {
	entered, release := make(chan struct{}), make(chan struct{})
	var once sync.Once
	finish := func() { once.Do(func() { close(release) }) }
	var calls atomic.Int32
	c, fields := compactFixture(t, func(w http.ResponseWriter, r *http.Request) {
		if calls.Add(1) == 1 {
			close(entered)
		}
		select {
		case <-release:
		case <-r.Context().Done():
			t.Error("Drain cancelled an accepted summary")
			return
		}
		jsonResponse(w, 200, j.New("choices", []any{j.New("message", j.New("content", "Accepted summary."), "finish_reason", "stop")}))
	})
	defer finish()
	c.h.compactionMu.Lock()
	c.h.compactor = c
	c.h.compactionMu.Unlock()
	if err := c.schedule(compactEntry{user: "user-1", directory: stringValue(fields.Get("directory")), session: "chat", through: 2}); err != nil {
		t.Fatal(err)
	}
	ticked := make(chan error, 1)
	go func() { ticked <- c.tick(1000) }()
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel()
	select {
	case <-entered:
	case <-ctx.Done():
		t.Fatal("Compaction never reached the controlled model")
	}
	c.h.stopServiceStarts()
	drained := make(chan error, 1)
	go func() { drained <- c.h.drainCompactor(ctx) }()
	for {
		c.mu.Lock()
		quiescing := c.quiescing
		c.mu.Unlock()
		if quiescing {
			break
		}
		if executionPause(ctx, time.Millisecond, nil) != nil {
			t.Fatal(ctx.Err())
		}
	}
	select {
	case err := <-drained:
		t.Fatal("Drain discarded the accepted model", err)
	default:
	}
	if c.ctx.Err() != nil {
		t.Fatal("Drain cancelled its accepted inference")
	}
	if err := c.schedule(compactEntry{user: "user-1", directory: stringValue(fields.Get("directory")), session: "chat", through: 3}); err != nil {
		t.Fatal(err)
	}
	finish()
	select {
	case err := <-ticked:
		if err != nil {
			t.Fatal(err)
		}
	case <-ctx.Done():
		t.Fatal("Accepted inference did not finish")
	}
	select {
	case err := <-drained:
		if err != nil {
			t.Fatal(err)
		}
	case <-ctx.Done():
		t.Fatal("Returned summary did not publish during drain")
	}
	saved, err := c.h.contextDocument(fields)
	if err != nil {
		t.Fatal(err)
	}
	message := objectValue(values(saved.Get("messages"))[1])
	if !strings.Contains(string(j.Encode(message.Get("compact"))), "Accepted summary.") || calls.Load() != 1 {
		t.Fatal("Drain lost its accepted summary or started another model", message, calls.Load())
	}
	c.h.stopCompactor()
	c.h.startCompactor(nil)
	if c.h.compactor != nil {
		t.Fatal("A late caller reopened compaction during application shutdown")
	}
}
