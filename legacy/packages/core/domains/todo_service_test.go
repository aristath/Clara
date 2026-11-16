package domains

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"

	tasks "github.com/aristath/todo-app/tasks"
)

// The controlled service uses the app-owned engine and disposable stores only.
func taskApplication(t *testing.T, root, appRoot, user string, effect func(context.Context, string, string, any) (any, error)) *Handler {
	t.Helper()
	connection := filepath.Join(root, "todo-app.json")
	if _, err := os.Stat(connection); os.IsNotExist(err) {
		engine := tasks.NewEngine()
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			var q map[string]any
			if err := json.NewDecoder(r.Body).Decode(&q); err != nil {
				t.Error(err)
				w.WriteHeader(400)
				return
			}
			value, err := engine.Run(q)
			w.Header().Set("Content-Type", "application/json")
			if err != nil {
				w.WriteHeader(400)
				_ = json.NewEncoder(w).Encode(map[string]any{"error": err.Error()})
				return
			}
			_ = json.NewEncoder(w).Encode(value)
		}))
		t.Cleanup(server.Close)
		data, _ := json.Marshal(map[string]string{"url": server.URL, "token": "controlled"})
		if err = os.MkdirAll(root, 0700); err != nil {
			t.Fatal(err)
		}
		if err = os.WriteFile(connection, data, 0600); err != nil {
			t.Fatal(err)
		}
	}
	return New(root, appRoot, user, effect)
}
