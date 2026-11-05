// Disposable HTTP owner used by the existing TS regression fixtures. This entry
// is built only by the test setup and refuses roots outside the temporary tree.
package main

import (
	"context"
	"flag"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"

	auth "github.com/aristath/go-auth"
	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
)

func object(v any) *j.Object { o, _ := v.(*j.Object); return o }
func main() {
	socketPath := flag.String("socket", "", "disposable fixture socket")
	flag.Parse()
	if *socketPath == "" {
		panic("an explicit disposable socket is required")
	}
	base, err := storage.CanonicalWritePath(os.TempDir())
	if err != nil {
		panic(err)
	}
	var mu sync.Mutex
	owners := map[string]*auth.Owner{}
	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-Clara-Proxy-Owner") != "1" {
			http.Error(w, "Private fixture request required", 403)
			return
		}
		data, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 50*1024*1024))
		if err != nil {
			http.Error(w, "Invalid fixture request", 400)
			return
		}
		value, err := j.Decode(data)
		q := object(value)
		if err != nil || q == nil {
			http.Error(w, "Invalid fixture request", 400)
			return
		}
		root, _ := q.Get("root").(string)
		root, err = storage.CanonicalWritePath(root)
		relative, relErr := filepath.Rel(base, root)
		if err != nil || relErr != nil || relative == "." || relative == ".." || strings.HasPrefix(relative, ".."+string(filepath.Separator)) {
			http.Error(w, "Only disposable roots are allowed", 403)
			return
		}
		mu.Lock()
		owner := owners[root]
		if owner == nil {
			owner = auth.NewOwner(root, "user-1")
			owners[root] = owner
		}
		mu.Unlock()
		var reply *j.Object
		now, _ := q.Get("now").(float64)
		if now == 0 {
			now = float64(time.Now().UnixMilli())
		}
		switch q.Get("op") {
		case "browserUser":
			if at, ok := q.Get("at").(float64); ok {
				now = at
			}
			cookie, _ := q.Get("cookie").(string)
			reply = j.New("result", owner.BrowserUser(cookie, now))
		case "_test_sessionCookies":
			user, _ := q.Get("user").(string)
			cookies, err := owner.SessionCookies(user, now)
			if err != nil {
				reply = j.New("error", err.Error())
			} else {
				rows := []any{}
				for _, cookie := range cookies {
					rows = append(rows, cookie)
				}
				reply = j.New("result", rows)
			}
		default:
			op, _ := q.Get("op").(string)
			reply = owner.Call(op, q)
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write(j.Encode(j.New("value", reply)))
	})
	listener, err := net.Listen("unix", *socketPath)
	if err != nil {
		panic(err)
	}
	if err := storage.Chmod(*socketPath, 0600); err != nil {
		panic(err)
	}
	server := &http.Server{Handler: handler, ReadHeaderTimeout: time.Minute}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer stop()
	// The fixture belongs to its Node parent even when that test worker exits
	// before afterAll can run. EOF closes only this disposable owner.
	go func() {
		_, _ = io.Copy(io.Discard, os.Stdin)
		stop()
	}()
	go func() {
		<-ctx.Done()
		deadline, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		_ = server.Shutdown(deadline)
	}()
	fmt.Println("AUTH_TEST_OWNER " + *socketPath)
	if err := server.Serve(listener); err != nil && err != http.ErrServerClosed {
		panic(err)
	}
	mu.Lock()
	for _, owner := range owners {
		owner.Close()
	}
	mu.Unlock()
}
