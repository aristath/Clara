package store

import (
	"reflect"
	"testing"
)

func TestPublicResultsRemainIsolated(t *testing.T) {
	for _, source := range []string{"create", "update", "get", "query"} {
		t.Run(source, func(t *testing.T) {
			s := testStore(t)
			input := testInput()
			input["metadata"] = Object{"nested": Object{"key": "kept"}, "list": []any{"kept"}}
			item, err := s.create(input, nil)
			if err != nil {
				t.Fatal(err)
			}
			row := item
			switch source {
			case "update":
				row, err = s.update(item["id"], Object{"description": "Updated"}, nil)
			case "get":
				var record Object
				record, err = s.files.get(item["id"])
				if err == nil {
					row = publicItem(record)
				}
			case "query":
				var result Object
				result, err = s.query(nil)
				if err == nil {
					row = object(array(result["items"])[0])
				}
			}
			if err != nil {
				t.Fatal(err)
			}
			for _, key := range []string{"revision", "createdAt", "updatedAt"} {
				if _, exists := row[key]; exists {
					t.Fatalf("public result exposes %s", key)
				}
			}
			before, err := s.files.get(item["id"])
			if err != nil {
				t.Fatal(err)
			}
			receipts := clone(pending(t, s))
			if _, err = s.query(nil); err != nil {
				t.Fatal(err)
			} // Keep a warm cache throughout the mutation.
			row["title"] = "Unsaved"
			row["revision"] = float64(999)
			object(row["at"])["year"] = float64(1900)
			metadata := object(row["metadata"])
			object(metadata["nested"])["key"] = "Unsaved"
			array(metadata["list"])[0] = "Unsaved"
			stored, err := s.files.get(item["id"])
			if err != nil || !reflect.DeepEqual(stored, before) {
				t.Fatalf("returned result changed storage: %v %v", stored, err)
			}
			result, err := s.query(nil)
			if err != nil || !reflect.DeepEqual(result["items"], []any{publicItem(before)}) {
				t.Fatalf("returned result changed cache: %v %v", result, err)
			}
			if !reflect.DeepEqual(pending(t, s), receipts) {
				t.Fatal("returned result changed the durable outbox")
			}
		})
	}
}

func TestSearchKeepsOrderAndMatchesOnlyPublicContent(t *testing.T) {
	s := testStore(t)
	for _, title := range []string{"Ημικρανία", "Dinner"} {
		input := testInput()
		input["title"] = title
		input["description"] = "Plans"
		input["metadata"] = Object{"nested": Object{"place": "Αθήνα"}}
		if _, err := s.create(input, nil); err != nil {
			t.Fatal(err)
		}
	}
	all, err := s.query(nil)
	if err != nil {
		t.Fatal(err)
	}
	for _, query := range []string{"", " \t ", "...!?"} {
		got, err := s.query(Object{"query": query})
		if err != nil || !reflect.DeepEqual(got, all) {
			t.Fatalf("unfiltered query %q changed results: %v %v", query, got, err)
		}
	}
	for query, want := range map[string]int{"ημικρανία": 1, "PLANS Αθήνα": 2, "DINNER Αθήνα": 1, "missing": 0, "revision": 0, "createdAt": 0} {
		got, err := s.query(Object{"query": query})
		if err != nil || len(array(got["items"])) != want {
			t.Fatalf("query %q: %v %v", query, got, err)
		}
		if want == 1 && query == "DINNER Αθήνα" && object(array(got["items"])[0])["id"] != float64(2) {
			t.Fatal("search selected the wrong record")
		}
	}
}
