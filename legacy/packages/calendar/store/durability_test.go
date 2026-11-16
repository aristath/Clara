package store

import (
	"os"
	"path/filepath"
	"testing"
)

func TestNumericSpellingsRemainUsableAcrossReopen(t *testing.T) {
	e := NewEngine()
	root := t.TempDir()
	config, _ := filepath.Abs("../../../data/calendar.json")
	run := func(q Object) any {
		t.Helper()
		q["directory"] = root
		q["calendarConfig"] = config
		v, err := e.Run(q)
		if err != nil {
			t.Fatal(err)
		}
		return v
	}
	for i := 0; i < 3; i++ {
		run(Object{"op": "create", "input": Object{"title": "Understood", "at": Object{"year": "2026", "month": "11", "day": "3"}, "recurrence": Object{"frequency": "daily", "count": "3"}}})
	}
	if obj := object(run(Object{"op": "get", "id": "3"})); obj["id"] != float64(3) {
		t.Fatal(obj)
	}
	path := filepath.Join(root, "items/0000/3.json")
	record := object(run(Object{"op": "record", "id": "3"}))
	record["id"] = "3"
	record["revision"] = "0"
	b, _ := jsonBytes(record, false)
	if err := os.WriteFile(path, b, 0600); err != nil {
		t.Fatal(err)
	}
	e = NewEngine()
	if obj := object(run(Object{"op": "get", "id": "3"})); obj["id"] != float64(3) || obj["revision"] != nil {
		t.Fatal(obj)
	}
	if result := object(run(Object{"op": "queryResult"})); len(array(result["items"])) != 3 || len(array(result["warnings"])) != 0 {
		t.Fatal(result)
	}
}
