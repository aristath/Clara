package workspacefiles

import (
	"os"
	"reflect"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestPathExpansionMatchesTypeScriptCapture(t *testing.T) {
	data, err := os.ReadFile("testdata/paths-predecessor.json")
	if err != nil {
		t.Fatal(err)
	}
	value, err := j.Decode(data)
	if err != nil {
		t.Fatal(err)
	}
	fixture := value.(*j.Object)
	for _, value := range fixture.Get("cases").([]any) {
		row := value.(*j.Object)
		q := row.Without("result", "error", "calls")
		for _, key := range []string{"root", "home", "workspace", "playbooks"} {
			q.Set(key, fixture.Get(key))
		}
		original := string(j.Encode(q))
		calls, resolved := []any{}, []any{}
		var reply *j.Object
		for {
			q.Set("resolved", resolved)
			reply = Expand(q)
			cwd, ok := reply.Get("cwd").(string)
			if !ok {
				break
			}
			calls = append(calls, cwd)
			resolved = append(resolved, "/resolved/"+cwd)
		}
		if !reflect.DeepEqual(calls, row.Get("calls")) {
			t.Fatalf("%s callback order changed: %s", original, j.Encode(calls))
		}
		if row.Has("error") {
			if reply.Get("error") != row.Get("error") {
				t.Fatalf("%s got %s, want error %v", original, j.Encode(reply), row.Get("error"))
			}
		} else if reply.Get("error") != nil || !j.DeepEqual(reply.Get("result"), row.Get("result")) {
			t.Fatalf("%s got %s, want %s", original, j.Encode(reply), j.Encode(row.Get("result")))
		}
		q.Del("resolved")
		if string(j.Encode(q)) != original {
			t.Fatal("path expansion changed its request")
		}
	}
}
