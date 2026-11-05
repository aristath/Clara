package conversations

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestPrivacyTypeScriptPredecessor(t *testing.T) {
	data, err := os.ReadFile("testdata/privacy-predecessor.json")
	if err != nil {
		t.Fatal(err)
	}
	decoded, err := Decode(data)
	if err != nil {
		t.Fatal(err)
	}
	for index, value := range arr(obj(decoded).Get("cases")) {
		c := obj(value)
		t.Run(fmt.Sprintf("%02d-%s", index, str(c.Get("command"))), func(t *testing.T) {
			directory := t.TempDir()
			before := obj(c.Get("before"))
			for _, id := range before.Keys() {
				file := obj(before.Get(id))
				if err := os.WriteFile(filepath.Join(directory, id+".md"), []byte(str(file.Get("text"))), os.FileMode(num(file.Get("mode")))); err != nil {
					t.Fatal(err)
				}
			}
			input := obj(c.Get("input"))
			id := str(input.Get("sessionId"))
			if id == "" {
				id = "chat"
			}
			user := str(c.Get("userId"))
			command := str(c.Get("command"))
			unlocked := arr(obj(c.Get("unlocked")).Get(user))
			restored := privacySalt
			defer func() { privacySalt = restored }()
			if command == "private" && obj(c.Get("error")) == nil && c.Get("value") == true {
				expected, _ := Parse(str(obj(obj(c.Get("after")).Get(id)).Get("text")))
				salt := str(obj(obj(obj(obj(expected.Get("metadata")).Get("meta")).Get("privacy")).Get("password")).Get("salt"))
				privacySalt = func() string { return salt }
			}
			q := New("op", "autonomy", "action", "privacy", "command", command, "directory", directory, "sessionId", id, "userId", user, "unlocked", unlocked, "now", c.Get("now"))
			result := any(nil)
			var failure string
			if command == "private" || command == "public" || command == "unlock" || command == "lock" {
				q.Set("command", "prepare")
				q.Set("change", command)
				q.Set("password", input.Get("password"))
				q.Set("signalChange", input.Get("signalChange"))
				prepared := obj(autonomy(q))
				failure = str(prepared.Get("error"))
				decision := obj(prepared.Get("value"))
				if failure == "" {
					if plan := obj(decision.Get("plan")); plan != nil {
						reply := obj(autonomy(New("op", "autonomy", "action", "mutation", "command", "privacy", "directory", directory, "sessionId", id, "plan", plan, "now", c.Get("now"), "updateReadState", true)))
						failure = str(reply.Get("error"))
						decision = New("result", obj(reply.Get("value")).Get("value"))
					}
					result = obj(decision.Get("result")).Get("value")
					if grant := obj(decision.Get("result")).Get("grant"); grant == true && !contains(unlocked, id) {
						unlocked = append(unlocked, id)
					} else if grant == false {
						unlocked = without(unlocked, id)
					}
				}
				if command == "lock" {
					unlocked = without(unlocked, id)
				}
			} else {
				row := obj(input.Get("row"))
				if row == nil {
					saved, e := Read(directory, id)
					if e != nil {
						t.Fatal(e)
					}
					m := obj(obj(saved.Get("chat")).Get("metadata"))
					row = New("id", m.Get("id"), "name", m.Get("name"), "meta", string(Encode(m.Get("meta"))))
				}
				q.Set("row", row)
				if input.Has("userId") {
					q.Set("userId", input.Get("userId"))
					q.Set("unlocked", obj(c.Get("unlocked")).Get(str(input.Get("userId"))))
				}
				reply := obj(autonomy(q))
				failure = str(reply.Get("error"))
				result = reply.Get("value")
			}
			if expected := obj(c.Get("error")); expected != nil {
				message := str(expected.Get("message"))
				if strings.HasPrefix(message, "Conversation ") && strings.Contains(message, ".md needs repair: ") {
					message = strings.SplitN(message, " needs repair: ", 2)[1]
				}
				if failure != message {
					t.Fatalf("error %q expected %v", failure, expected.Get("message"))
				}
			} else {
				if failure != "" {
					t.Fatal(failure)
				}
				privacyEqual(t, c.Get("value"), result)
			}
			expectedGrants := arr(obj(c.Get("unlockedAfter")).Get(user))
			if c.Get("correction") == "failed-unlock-must-not-grant" {
				// The predecessor granted access before its failed write. The goal
				// explicitly requires failed updates never to grant access.
				if !contains(expectedGrants, id) {
					t.Fatal("missing captured predecessor defect")
				}
				expectedGrants = without(expectedGrants, id)
			}
			privacyEqual(t, expectedGrants, unlocked)
			after := obj(c.Get("after"))
			for _, id := range after.Keys() {
				file := obj(after.Get(id))
				var actual string
				path, e := Path(directory, id)
				if e != nil {
					t.Fatal(e)
				}
				body, e := os.ReadFile(path)
				if e != nil {
					t.Fatal(e)
				}
				actual = string(body)
				if actual != file.Get("text") {
					t.Fatalf("%s document differs:\n%s\nexpected:\n%s", id, actual, file.Get("text"))
				}
				info, e := os.Stat(path)
				if e != nil {
					t.Fatal(e)
				}
				if float64(info.Mode().Perm()) != file.Get("mode") {
					t.Fatal("mode changed")
				}
			}
		})
	}
}
func contains(values []any, id string) bool {
	for _, v := range values {
		if v == id {
			return true
		}
	}
	return false
}
func without(values []any, id string) []any {
	result := []any{}
	for _, v := range values {
		if v != id {
			result = append(result, v)
		}
	}
	return result
}
func privacyEqual(t *testing.T, expected, actual any) {
	t.Helper()
	e, _ := j.Canonical(expected)
	a, _ := j.Canonical(actual)
	if e != a {
		t.Fatalf("expected %s got %s", e, a)
	}
}
