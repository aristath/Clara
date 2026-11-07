package conversations

import (
	"os"
	"testing"
)

func TestInnerPlaybookPolicyMatchesActualTypeScript(t *testing.T) {
	data, err := os.ReadFile("testdata/inner-playbook-policy-predecessor.json")
	if err != nil {
		t.Fatal(err)
	}
	decoded, err := Decode(data)
	if err != nil {
		t.Fatal(err)
	}
	for _, value := range arr(obj(decoded).Get("captures")) {
		row := obj(value)
		t.Run(str(row.Get("label")), func(t *testing.T) {
			q := New("op", "autonomy", "action", "tool-policy", "command", "authorize-playbook", "directory", t.TempDir(), "userId", "user-1", "playbook", row.Get("playbook"))
			if row.Has("scope") {
				q.Set("scope", row.Get("scope"))
			}
			reply := obj(autonomy(q))
			expected := obj(row.Get("expected"))
			if reply.Get("error") != expected.Get("error") || expected.Get("error") == nil && reply.Get("value") != nil {
				t.Fatalf("got %s; predecessor %s", Encode(reply), Encode(expected))
			}
		})
	}
}
