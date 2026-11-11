package main

import (
	"bytes"
	"context"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/aristath/Clara/packages/core"
	j "github.com/aristath/go-storage/jsonvalue"
)

func commandPeer(t *testing.T, handle func(*j.Object) *j.Object) {
	t.Helper()
	home := t.TempDir()
	t.Setenv("HOME", home)
	root := filepath.Join(home, ".clara")
	if err := os.Mkdir(root, 0700); err != nil {
		t.Fatal(err)
	}
	listener, err := net.Listen("unix", filepath.Join(root, core.OwnerSocketName))
	if err != nil {
		t.Fatal(err)
	}
	server := http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/_clara/domains" || r.Header.Get(core.ProxyOwnerHeader) != "1" {
			t.Error("Command bypassed the existing private owner")
		}
		data, err := io.ReadAll(r.Body)
		if err != nil {
			t.Error(err)
			return
		}
		value, err := j.Decode(data)
		if err != nil {
			t.Error(err)
			return
		}
		if object(value).Get("domain") != "soul-runtime" {
			t.Error("Wrong owner domain")
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write(j.Encode(j.New("value", handle(object(value)))))
	})}
	go server.Serve(listener)
	t.Cleanup(func() { server.Close() })
}

func TestManualCommandPreservesProfileLargeUnicodeRowsAndAcknowledgesResult(t *testing.T) {
	text := strings.Repeat("Exact α😀", 160000)
	rows := []any{j.New("user_id", "_user-1", "message_id", 1, "type", "heart", "message_content", text)}
	calls := []string{}
	commandPeer(t, func(q *j.Object) *j.Object {
		calls = append(calls, j.String(q.Get("command")))
		if q.Get("user") != "_user-1" || q.Get("callId") != "original-mark" {
			t.Error("Lost explicit owning profile or invocation", q)
		}
		if q.Get("command") == "mark" && !j.DeepEqual(q.Get("rows"), rows) {
			t.Error("Large streamed UTF-8 input changed")
		}
		return j.New("ready", true, "result", j.New("result", j.New("ok", true, "updated", 1)))
	})
	var out bytes.Buffer
	if err := run(t.Context(), []string{"mark", "--user", "_user-1", "--id", "original-mark"}, bytes.NewReader(j.Encode(rows)), &out); err != nil {
		t.Fatal(err)
	}
	if strings.Join(calls, ",") != "mark,ack" || !strings.Contains(out.String(), `"updated": 1`) {
		t.Fatal("Result was lost or unacknowledged", calls, out.String())
	}
}

func TestManualCommandKeepsScheduleDisablementSeparateAndReportsUncertainIdentity(t *testing.T) {
	commandPeer(t, func(q *j.Object) *j.Object {
		if q.Get("command") == "start" {
			return j.New("ready", false)
		}
		return j.New("error", "Owner is temporarily unavailable")
	})
	err := run(context.Background(), []string{"update", "--user", "user-1", "--id", "retained-command"}, strings.NewReader(""), io.Discard)
	if err == nil || !strings.Contains(err.Error(), "--id retained-command") {
		t.Fatal("Uncertain command lost its recovery identity", err)
	}
}

func TestManualReadNormalizesNumbersAndDoesNotBootstrapOfflineStores(t *testing.T) {
	commandPeer(t, func(q *j.Object) *j.Object {
		if q.Get("command") != "count" || q.Get("threshold") != float64(3) {
			t.Error("Numeric selection changed", q)
		}
		return j.New("result", []any{j.New("count", 7)})
	})
	if err := run(t.Context(), []string{"count", "--user", "user-1", "--threshold", "3.9"}, strings.NewReader(""), io.Discard); err != nil {
		t.Fatal(err)
	}
	home := t.TempDir()
	t.Setenv("HOME", home)
	if err := run(t.Context(), []string{"update", "--user", "user-1"}, strings.NewReader(""), io.Discard); err == nil {
		t.Fatal("Missing owner succeeded")
	}
	if _, err := os.Stat(filepath.Join(home, ".clara")); !os.IsNotExist(err) {
		t.Fatal("Operator bootstrapped a second store", err)
	}
}
