package domains

import (
	"context"
	"errors"
	"strings"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestMediaReferencesObserveCurrentSoleOwnerAndRetainedTools(t *testing.T) {
	const first = "11111111-1111-1111-1111-111111111111"
	const second = "22222222-2222-2222-2222-222222222222"
	const unrelated = "33333333-3333-3333-3333-333333333333"
	runs := any([]any{j.New("id", "active-run", "reference", first)})
	active := any([]any{j.New("toolInvocation", j.New("name", "generate_image"), "args", j.New("reference", second), "media", j.New("observed", unrelated)), j.New("media", unrelated)})
	var unavailable bool
	h := New(t.TempDir(), t.TempDir(), "user-1", func(_ context.Context, action, user string, _ any) (any, error) {
		if user != "user-1" {
			t.Fatal("Reference snapshot lost its internal profile")
		}
		switch action {
		case "playbookReferences":
			if unavailable {
				return nil, errors.New("Runtime storage unavailable")
			}
			return runs, nil
		case "domainObservations":
			return j.New("active", active), nil
		default:
			t.Fatalf("Unexpected callback %s", action)
			return nil, nil
		}
	})
	defer h.Close()
	check := func(want ...string) string {
		t.Helper()
		value, err := h.currentMediaReferences(context.Background())
		if err != nil {
			t.Fatal(err)
		}
		encoded := string(j.Encode(value))
		for _, id := range want {
			if !strings.Contains(encoded, id) {
				t.Fatalf("Missing live reference %s: %s", id, encoded)
			}
		}
		if strings.Contains(encoded, unrelated) {
			t.Fatal("Library observations pinned unrelated media", encoded)
		}
		return encoded
	}
	check(first, second)
	runs = []any{}
	active = []any{}
	if text := check(); strings.Contains(text, first) || strings.Contains(text, second) {
		t.Fatal("Stale accepted snapshot retained expired references", text)
	}
	for _, damage := range []string{"owner outage", "missing playbook inventory", "missing tool inventory"} {
		t.Run(damage, func(t *testing.T) {
			unavailable = damage == "owner outage"
			runs, active = []any{}, []any{}
			if damage == "missing playbook inventory" {
				runs = nil
			}
			if damage == "missing tool inventory" {
				active = nil
			}
			if value, err := h.currentMediaReferences(context.Background()); err == nil || value != nil {
				t.Fatal("Unavailable source became authoritative empty references", value, err)
			}
		})
	}
	unavailable = false
	runs, active = []any{j.New("reference", first)}, []any{}
	check(first)
}
