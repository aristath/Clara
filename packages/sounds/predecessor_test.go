package sounds

import (
	"context"
	"encoding/base64"
	"fmt"
	j "github.com/aristath/go-storage/jsonvalue"
	"os"
	"path/filepath"
	"testing"
)

func fixture(t *testing.T) *j.Object {
	t.Helper()
	data, err := os.ReadFile("testdata/predecessor.json")
	if err != nil {
		t.Fatal(err)
	}
	value, err := j.Decode(data)
	if err != nil {
		t.Fatal(err)
	}
	return obj(value)
}
func TestTypeScriptPredecessor(t *testing.T) {
	f := fixture(t)
	for i, value := range arr(f.Get("cases")) {
		c := obj(value)
		t.Run(fmt.Sprint(i), func(t *testing.T) {
			q := obj(j.Clone(c.Get("request")))
			restored, err := j.DecodeSpecialNumbers(q, arr(q.Get("numbers")))
			if err != nil {
				t.Fatal(err)
			}
			reply := Run(context.Background(), obj(restored))
			if c.Has("error") {
				if reply.Get("error") != c.Get("error") {
					t.Fatalf("expected %v; got %s", c.Get("error"), j.Encode(reply))
				}
				return
			}
			if reply.Has("error") {
				t.Fatal(reply.Get("error"))
			}
			expectedEnvelope := obj(j.Clone(c.Get("result")))
			expected, err := j.DecodeSpecialNumbers(expectedEnvelope, arr(expectedEnvelope.Get("numbers")))
			if err != nil {
				t.Fatal(err)
			}
			if !j.DeepEqual(reply.Get("result"), obj(expected).Get("value")) {
				t.Fatalf("expected %s; got %s", j.Encode(obj(expected).Get("value")), j.Encode(reply.Get("result")))
			}
		})
	}
}

func TestTypeScriptCatalogPredecessor(t *testing.T) {
	f := fixture(t)
	io := obj(f.Get("io"))
	root := t.TempDir()
	library := filepath.Join(root, "data/female-sounds")
	user := filepath.Join(root, "users/user-1")
	if err := os.MkdirAll(filepath.Join(library, "expressions"), 0700); err != nil {
		t.Fatal(err)
	}
	for _, filename := range []string{"v1-laugh-short-01.opus", "v1-laugh-short-02.opus"} {
		data, err := os.ReadFile(filepath.Join("../../data/female-sounds/expressions", filename))
		if err != nil {
			t.Fatal(err)
		}
		if err = os.WriteFile(filepath.Join(library, "expressions", filename), data, 0600); err != nil {
			t.Fatal(err)
		}
	}
	q := j.New("userDir", user, "libraryRoot", library)
	call := func(op string, value any, sequence any) *j.Object {
		t.Helper()
		request := q.Copy().Merge(j.New("op", op, "value", value))
		if sequence != nil {
			request.Set("sequence", sequence)
		}
		return Run(context.Background(), request)
	}
	ops := arr(io.Get("operations"))
	compare := func(index int, result *j.Object) {
		t.Helper()
		expected := obj(ops[index])
		if result.Get("error") != expected.Get("error") {
			t.Fatalf("operation %v error %v != %v", expected.Get("op"), result.Get("error"), expected.Get("error"))
		}
		if !expected.Has("error") && !j.DeepEqual(result.Get("result"), expected.Get("result")) {
			t.Fatalf("operation %v expected %s, got %s", expected.Get("op"), j.Encode(expected.Get("result")), j.Encode(result.Get("result")))
		}
	}
	compare(0, call("load", nil, nil))
	prepared := call("prepare-save", io.Get("input"), nil)
	if prepared.Has("error") {
		t.Fatal(prepared.Get("error"))
	}
	saved := Run(context.Background(), q.Copy().Merge(j.New("op", "publish", "plan", prepared.Get("result"))))
	compare(1, saved)
	compare(2, call("prepare-save", io.Get("input"), nil))
	compare(3, call("context", nil, nil))
	compare(4, call("available", nil, nil))
	compare(5, call("preview", io.Get("preview"), "public"))
	data, err := os.ReadFile(filepath.Join(user, "sound-library.json"))
	if err != nil {
		t.Fatal(err)
	}
	if string(data) != io.Get("persisted") {
		t.Fatal("published catalog bytes differ from TypeScript")
	}
}

func TestTypeScriptRenderedAudioPredecessor(t *testing.T) {
	f := fixture(t)
	expected := obj(f.Get("rendered"))
	user := t.TempDir()
	library, err := filepath.Abs("../../data/female-sounds")
	if err != nil {
		t.Fatal(err)
	}
	q := j.New("libraryRoot", library, "userDir", user, "catalog", expected.Get("catalog"), "sequence", expected.Get("sequence"), "choices", []any{float64(0), float64(0)})
	prepared := Run(context.Background(), q.Copy().Merge(j.New("op", "prepare-render")))
	if prepared.Has("error") {
		t.Fatal(prepared.Get("error"))
	}
	reply := Run(context.Background(), q.Copy().Merge(j.New("op", "render", "plan", prepared.Get("result"))))
	if reply.Has("error") {
		t.Fatal(reply.Get("error"))
	}
	value := obj(reply.Get("result"))
	audio, err := base64.StdEncoding.DecodeString(str(value.Get("audioBase64")))
	if err != nil {
		t.Fatal(err)
	}
	if digest(audio) != expected.Get("audioSha256") || float64(len(audio)) != expected.Get("bytes") {
		t.Fatal("rendered audio differs from actual TypeScript PCM/WAV")
	}
	if !j.DeepEqual(value.Get("steps"), expected.Get("steps")) || value.Get("durationSeconds") != expected.Get("durationSeconds") {
		t.Fatal("timeline differs from TypeScript")
	}
}
