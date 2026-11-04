package auth

import (
	"encoding/json"
	"fmt"
	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
	"os"
	"path/filepath"
	"reflect"
	"testing"
)

func newTestStore(t *testing.T) *store {
	t.Helper()
	root := t.TempDir()
	return &store{Root: root, Shared: filepath.Join(root, "shared"), Users: filepath.Join(root, "users"), DefaultUser: "user-1", Now: 5000, write: storage.WriteFile}
}
func execute(s *store, q *j.Object) (any, error) {
	s.plan = nil
	s.before = nil
	var result any
	var err error
	if q.Get("op") == "profile" {
		result, err = s.profile(cleanUser(text(q.Get("user"))))
	} else {
		result, err = s.operation(q)
	}
	if err == nil && s.plan != nil {
		s.plan.Set("result", result)
		result, _, err = s.publish(s.plan)
	}
	return result, err
}
func clean(v any) any {
	switch x := v.(type) {
	case *j.Object:
		r := j.New()
		for _, k := range x.Keys() {
			value := x.Get(k)
			if k == "token" || k == "pinSalt" || k == "pinHash" {
				value = "<" + k + ">"
			} else {
				value = clean(value)
			}
			r.Set(k, value)
		}
		return r
	case []any:
		r := []any{}
		for _, v := range x {
			r = append(r, clean(v))
		}
		return r
	default:
		return v
	}
}
func equalJSON(t *testing.T, want, got any) {
	t.Helper()
	var a, b any
	_ = json.Unmarshal(j.Encode(want), &a)
	_ = json.Unmarshal(j.Encode(got), &b)
	if !reflect.DeepEqual(a, b) {
		t.Fatalf("want %s\ngot  %s", j.Encode(want), j.Encode(got))
	}
}
func TestTypeScriptPredecessor(t *testing.T) {
	data, err := os.ReadFile("testdata/predecessor.json")
	if err != nil {
		t.Fatal(err)
	}
	v, err := j.Decode(data)
	if err != nil {
		t.Fatal(err)
	}
	fixture := object(v)
	s := newTestStore(t)
	s.DefaultUser = text(fixture.Get("defaultUser"))
	seed := object(fixture.Get("seed"))
	for _, name := range seed.Keys() {
		path := filepath.Join(s.Root, name)
		if err = os.MkdirAll(filepath.Dir(path), 0700); err != nil {
			t.Fatal(err)
		}
		if err = os.WriteFile(path, j.Encode(seed.Get(name)), 0600); err != nil {
			t.Fatal(err)
		}
	}
	for _, dir := range fixture.Get("directories").([]any) {
		if err = os.MkdirAll(filepath.Join(s.Root, text(dir)), 0700); err != nil {
			t.Fatal(err)
		}
	}
	for i, v := range fixture.Get("cases").([]any) {
		c := object(v)
		q := object(c.Get("query"))
		// The retired secret getter's revoked-device case is now a credential-free binding lookup.
		if q.Get("op") == "deviceSessionSecret" {
			q = q.Copy().Merge(j.New("op", "deviceBinding"))
		}
		t.Run(fmt.Sprintf("%02d-%s", i, text(q.Get("op"))), func(t *testing.T) {
			if q.Has("now") {
				q.Set("loginNow", q.Get("now"))
			}
			result, err := execute(s, q)
			if c.Has("error") {
				if err == nil || err.Error() != c.Get("error") {
					t.Fatalf("want error %v, got %v", c.Get("error"), err)
				}
			} else if err != nil {
				t.Fatal(err)
			}
			equalJSON(t, c.Get("result"), clean(result))
			files := object(c.Get("files"))
			for _, name := range files.Keys() {
				data, e := os.ReadFile(filepath.Join(s.Root, name))
				if e != nil {
					t.Fatal(e)
				}
				value, e := j.Decode(data)
				if e != nil {
					t.Fatal(e)
				}
				equalJSON(t, files.Get(name), clean(value))
			}
		})
	}
}
func TestTypeScriptProfileBoundaries(t *testing.T) {
	data, err := os.ReadFile("testdata/profiles-predecessor.json")
	if err != nil {
		t.Fatal(err)
	}
	v, err := j.Decode(data)
	if err != nil {
		t.Fatal(err)
	}
	fixture := object(v)
	for i, v := range fixture.Get("cases").([]any) {
		t.Run(fmt.Sprint(i), func(t *testing.T) {
			s := newTestStore(t)
			s.DefaultUser = text(fixture.Get("defaultUser"))
			c := object(v)
			if err = os.MkdirAll(s.Shared, 0700); err != nil {
				t.Fatal(err)
			}
			if err = os.WriteFile(s.path("users"), j.Encode(c.Get("input")), 0600); err != nil {
				t.Fatal(err)
			}
			result, err := execute(s, j.New("op", "profiles"))
			if c.Get("error") == true {
				if err == nil {
					t.Fatal("damaged profile state accepted")
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			equalJSON(t, c.Get("result"), result)
		})
	}
}
