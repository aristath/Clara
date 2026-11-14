package agenda

import (
	"encoding/json"
	tasks "github.com/aristath/todo-app/tasks"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
)

func attachTaskService(t *testing.T, e *Engine) {
	t.Helper()
	engine := tasks.NewEngine()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var q Object
		if err := json.NewDecoder(r.Body).Decode(&q); err != nil {
			t.Error(err)
			w.WriteHeader(400)
			return
		}
		value, err := engine.Run(q)
		if err != nil {
			w.WriteHeader(400)
			_ = json.NewEncoder(w).Encode(Object{"error": err.Error()})
			return
		}
		_ = json.NewEncoder(w).Encode(value)
	}))
	t.Cleanup(server.Close)
	path := filepath.Join(t.TempDir(), "todo-app.json")
	data, _ := json.Marshal(Object{"url": server.URL, "token": "controlled"})
	if err := os.WriteFile(path, data, 0600); err != nil {
		t.Fatal(err)
	}
	e.Todos.ConfigPath = path
}
