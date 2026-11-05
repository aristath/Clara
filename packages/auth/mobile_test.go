package auth

import (
	"fmt"
	"os"
	"path/filepath"
	"testing"

	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
)

func applyMobileTest(state, changes *j.Object) {
	for _, kind := range changes.Keys() {
		for _, key := range object(changes.Get(kind)).Keys() {
			value := object(changes.Get(kind)).Get(key)
			if value == nil {
				state.Ensure(kind).Del(key)
			} else {
				state.Ensure(kind).Set(key, value)
			}
		}
	}
}
func TestMobileTypeScriptPredecessor(t *testing.T) {
	data, err := os.ReadFile("testdata/mobile-predecessor.json")
	if err != nil {
		t.Fatal(err)
	}
	decoded, err := j.Decode(data)
	if err != nil {
		t.Fatal(err)
	}
	for i, entry := range object(decoded).Get("cases").([]any) {
		c := object(entry)
		t.Run(fmt.Sprintf("%02d-%s", i, text(c.Get("command"))), func(t *testing.T) {
			s := newTestStore(t)
			s.Now = number(c.Get("now"))
			if err := storage.MkdirAll(s.Shared, 0700); err != nil {
				t.Fatal(err)
			}
			for name, value := range map[string]any{"auth.json": j.New("revision", 0, "secret", "synthetic-browser-secret-never-production-000000", "secretUpdatedAt", 0, "attemptsUpdatedAt", nil, "attempts", j.New()), "paired-devices.json": c.Get("before")} {
				if err := os.WriteFile(filepath.Join(s.Shared, name), j.Encode(value), 0600); err != nil {
					t.Fatal(err)
				}
			}
			if err := os.WriteFile(filepath.Join(s.Shared, "security.initialized"), []byte("initialized\n"), 0600); err != nil {
				t.Fatal(err)
			}
			random := append([]any{}, c.Get("entropy").([]any)...)
			original := token
			defer func() { token = original }()
			token = func(n int) string {
				if n != 32 || len(random) == 0 {
					t.Fatalf("unexpected entropy request n=%d", n)
				}
				value := text(random[0])
				random = random[1:]
				return value
			}
			q := j.New("command", c.Get("command"), "input", c.Get("input"), "at", c.Get("now"), "mobile", c.Get("runtime"))
			m := newMobile(q)
			var result any
			if c.Get("command") == "binding" {
				result, err = s.device("deviceBinding", object(c.Get("input")))
			} else {
				result, err = s.mobileOperation(q, m)
			}
			if expected := object(c.Get("error")); expected != nil {
				problem, ok := err.(*mobileProblem)
				if !ok || problem.Error() != expected.Get("message") || float64(problem.status) != expected.Get("status") {
					t.Fatalf("wrong problem: %v", err)
				}
			} else {
				if err != nil {
					t.Fatal(err)
				}
				if s.plan != nil {
					s.plan.Set("result", result)
					result, _, err = s.publish(s.plan)
					if err != nil {
						t.Fatal(err)
					}
				}
				if c.Get("command") != "binding" {
					r := object(result)
					applyMobileTest(m.state, object(r.Get("mobile")))
					result = r.Get("value")
				}
				equalJSON(t, c.Get("value"), result)
			}
			equalJSON(t, c.Get("runtimeAfter"), m.state)
			after, err := os.ReadFile(filepath.Join(s.Shared, "paired-devices.json"))
			if err != nil {
				t.Fatal(err)
			}
			actual, err := j.Decode(after)
			if err != nil {
				t.Fatal(err)
			}
			equalJSON(t, c.Get("after"), actual)
			if len(random) != 0 {
				t.Fatalf("unused entropy entries: %d", len(random))
			}
		})
	}
}
