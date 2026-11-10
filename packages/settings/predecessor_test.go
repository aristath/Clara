package settings

import (
	"fmt"
	j "github.com/aristath/go-storage/jsonvalue"
	"os"
	"path/filepath"
	"testing"
)

func TestTypeScriptPredecessor(t *testing.T) {
	data, err := os.ReadFile("testdata/predecessor.json")
	if err != nil {
		t.Fatal(err)
	}
	fixture := object(decode(data))
	workspace := text(object(fixture.Get("context")).Get("workspace"))
	microphones := int(number(object(fixture.Get("context")).Get("microphones")))
	for i, value := range array(fixture.Get("cases")) {
		c := object(value)
		q, err := j.DecodeSpecialNumbers(j.Clone(c.Get("query")), array(c.Get("numbers")))
		if err != nil {
			t.Fatal(err)
		}
		query := object(q)
		t.Run(fmt.Sprintf("%04d-%s", i, text(query.Get("op"))), func(t *testing.T) {
			result, err := checked(func() any {
				switch query.Get("op") {
				case "parse":
					return parseDevice([]byte(text(query.Get("text"))))
				case "project-device":
					return deviceFrom(parseDevice([]byte(text(query.Get("text")))))
				case "validate-device":
					return validateDevice(query.Get("value"), microphones)
				case "validate-user":
					return validateUser(query.Get("value"), workspace)
				case "project-user":
					return userFrom(decode([]byte(text(query.Get("text")))), workspace)
				case "merge":
					return merge(object(query.Get("base")), object(query.Get("override")))
				default:
					panic("unknown fixture operation")
				}
			})
			if c.Has("error") {
				if err == nil || err.Error() != c.Get("error") {
					t.Fatalf("want error %v; got %v", c.Get("error"), err)
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			expectedValue := j.Clone(c.Get("result"))
			if c.Get("resultBase") == "defaults" {
				expectedValue = j.Clone(fixture.Get("defaults"))
				for _, path := range array(c.Get("deleted")) {
					keys := array(path)
					parent := object(expectedValue)
					for _, key := range keys[:len(keys)-1] {
						parent = object(parent.Get(text(key)))
					}
					parent.Del(text(keys[len(keys)-1]))
				}
				for _, v := range array(c.Get("patches")) {
					patch := object(v)
					keys := array(patch.Get("path"))
					if len(keys) == 0 {
						expectedValue = j.Clone(patch.Get("value"))
						continue
					}
					parent := object(expectedValue)
					for _, key := range keys[:len(keys)-1] {
						parent = object(parent.Get(text(key)))
					}
					parent.Set(text(keys[len(keys)-1]), j.Clone(patch.Get("value")))
				}
			}
			// The recent-history allowance is the sole new device default.
			if query.Get("op") == "project-device" {
				object(expectedValue).Set("recentHistoryPercent", 2.5)
			}
			expected, err := j.DecodeSpecialNumbers(expectedValue, array(c.Get("resultNumbers")))
			if err != nil {
				t.Fatal(err)
			}
			actual, nums := j.EncodeSpecialNumbers(result)
			wanted, wantNums := j.EncodeSpecialNumbers(expected)
			a, _ := j.Canonical(actual)
			b, _ := j.Canonical(wanted)
			if a != b || string(j.Encode(nums)) != string(j.Encode(wantNums)) {
				t.Fatalf("want %s numbers %s\ngot %s numbers %s", j.Encode(wanted), j.Encode(wantNums), j.Encode(actual), j.Encode(nums))
			}
		})
	}
}
func TestTypeScriptPersistedWrites(t *testing.T) {
	data, err := os.ReadFile("testdata/writes-predecessor.json")
	if err != nil {
		t.Fatal(err)
	}
	f := object(decode(data))
	s := testStore(t)
	s.Workspace = text(f.Get("workspace"))
	seed := object(f.Get("seed"))
	for kind, path := range map[string]string{"device": s.DevicePath, "user": s.UserPath} {
		if err = os.MkdirAll(filepath.Dir(path), 0700); err != nil {
			t.Fatal(err)
		}
		if err = os.WriteFile(path, j.Encode(seed.Get(kind)), 0600); err != nil {
			t.Fatal(err)
		}
	}
	for i, v := range array(f.Get("cases")) {
		c := object(v)
		q := object(c.Get("query"))
		t.Run(fmt.Sprint(i), func(t *testing.T) {
			publishOK(t, s, prepare(t, s, text(q.Get("op")), q.Get("value")))
			for kind, path := range map[string]string{"device": s.DevicePath, "user": s.UserPath} {
				want := j.Clone(c.Get(kind))
				if kind == "device" {
					object(want).Set("recentHistoryPercent", 2.5)
				}
				expected, _ := j.Canonical(want)
				actual, _ := j.Canonical(decode(mustRead(t, path)))
				if actual != expected {
					t.Fatalf("%s persisted output differs", kind)
				}
			}
			value, err := evaluate(func() any { return s.operation(j.New("op", "load")) })
			if err != nil {
				t.Fatal(err)
			}
			a, _ := j.Canonical(value)
			expected := object(j.Clone(c.Get("effective")))
			expected.Set("recentHistoryPercent", 2.5)
			b, _ := j.Canonical(expected)
			if a != b {
				t.Fatalf("effective output differs: %s vs %s", a, b)
			}
		})
	}
}
