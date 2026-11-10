package auth

import (
	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"

	"path/filepath"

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
