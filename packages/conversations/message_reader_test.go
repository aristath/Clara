package conversations

import (
	"os"
	"path/filepath"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestContinuationMatchesActualTypeScriptClassifications(t *testing.T) {
	data, err := os.ReadFile("testdata/continuation-predecessor.json")
	if err != nil {
		t.Fatal(err)
	}
	decoded, err := Decode(data)
	if err != nil {
		t.Fatal(err)
	}
	for _, value := range arr(decoded) {
		capture := obj(value)
		if actual := IsContinuation(str(capture.Get("text"))); actual != capture.Get("value") {
			t.Errorf("%q: got %v, want %v", capture.Get("text"), actual, capture.Get("value"))
		}
	}
}

func TestMessageReaderMatchesActualTypeScriptCallbacksAndBookmarkDocuments(t *testing.T) {
	data, err := os.ReadFile("testdata/message-reader-predecessor.json")
	if err != nil {
		t.Fatal(err)
	}
	decoded, err := Decode(data)
	if err != nil {
		t.Fatal(err)
	}
	for _, value := range arr(decoded) {
		capture := obj(value)
		t.Run(str(capture.Get("label")), func(t *testing.T) {
			root := t.TempDir()
			for _, path := range obj(capture.Get("before")).Keys() {
				if err := os.WriteFile(filepath.Join(root, path), []byte(str(obj(capture.Get("before")).Get(path))), 0600); err != nil {
					t.Fatal(err)
				}
			}
			owner := &Owner{}
			reply := owner.Call(New("op", "autonomy", "action", "tool-messages", "command", capture.Get("command"), "args", capture.Get("args"), "context", capture.Get("context"), "directory", root, "userId", capture.Get("user")), nil)
			transition := obj(reply.Get("value"))
			actual := New("result", transition.Get("value"))
			if transition.Get("error") != nil {
				actual = New("error", transition.Get("error"))
			}
			if reply.Get("error") != nil || !j.DeepEqual(actual, capture.Get("expected")) {
				t.Fatalf("Got %s; want %s; raw %s", Encode(actual), Encode(capture.Get("expected")), Encode(reply))
			}
			for _, path := range obj(capture.Get("after")).Keys() {
				actual, err := os.ReadFile(filepath.Join(root, path))
				if err != nil || string(actual) != str(obj(capture.Get("after")).Get(path)) {
					t.Fatalf("Changed canonical %s: %v\ngot %s\nwant %s", path, err, actual, str(obj(capture.Get("after")).Get(path)))
				}
			}
		})
	}
}
