package events

import (
	"errors"
	"reflect"
	"testing"
)

func TestOutboxScansPreserveSelectionAndPruningBoundaries(t *testing.T) {
	row := func(id string, created, next float64, delivered any) Object {
		return Object{"event": Object{"id": id}, "createdAt": created, "nextAttemptAt": next, "deliveredAt": delivered}
	}
	rows := []Object{
		row("b", 10, 9, nil), row("future", 1, 20, nil), row("a", 10, 9, nil),
		row("earlier", 5, 9, nil), row("delivered", 1, 1, float64(9)), row("at-boundary", 1, 1, float64(10)),
	}
	removed := []string{}
	backend := Backend{
		Visit: func(visit func(Object) error) error {
			for _, row := range rows {
				if err := visit(row); err != nil {
					return err
				}
			}
			return nil
		},
		Remove: func(path string) error { removed = append(removed, path); return nil },
	}
	value, err := Run("pending", Object{"at": "10", "limit": "2"}, backend, nil)
	if err != nil {
		t.Fatal(err)
	}
	ids := []string{}
	for _, value := range value.([]any) {
		ids = append(ids, text(object(object(value)["event"])["id"]))
	}
	if !reflect.DeepEqual(ids, []string{"earlier", "a"}) {
		t.Fatal("changed pending ordering or filtering", ids)
	}
	if value, err := Run("nextAttemptAt", Object{"at": "10"}, backend, nil); err != nil || value != float64(9) {
		t.Fatal("changed next-attempt selection", value, err)
	}
	if value, err := Run("prune", Object{"at": "10"}, backend, nil); err != nil || value != float64(1) || !reflect.DeepEqual(removed, []string{Path("delivered")}) {
		t.Fatal("changed pruning boundary", value, removed, err)
	}
}

func TestOutboxScansPreserveLimitValidationAndStorageErrors(t *testing.T) {
	failure := errors.New("inventory unavailable")
	for _, op := range []string{"pending", "nextAttemptAt", "prune"} {
		t.Run(op, func(t *testing.T) {
			visits := 0
			backend := Backend{Visit: func(visit func(Object) error) error { visits++; return failure }}
			for _, limit := range []any{"unclear", float64(1.5)} {
				_, err := Run(op, Object{"at": float64(10), "limit": limit}, backend, nil)
				if err == nil || err.Error() != "automation_event_limit_invalid" || visits != 0 {
					t.Fatal("invalid limit reached storage", err, visits)
				}
			}
			for _, limit := range []any{float64(0), float64(501)} {
				value, err := Run(op, Object{"at": float64(10), "limit": limit}, backend, nil)
				if op == "pending" {
					if err == nil || err.Error() != "automation_event_limit_invalid" || visits != 0 {
						t.Fatal("pending accepted an out-of-range limit", value, err, visits)
					}
				} else if value != nil || !errors.Is(err, failure) {
					t.Fatal("unused integer limit changed behavior or masked storage failure", value, err)
				}
			}
			backend.Visit = func(visit func(Object) error) error {
				row := Object{"event": Object{"id": "one"}, "createdAt": float64(1), "nextAttemptAt": float64(1)}
				if op == "prune" {
					row["deliveredAt"] = float64(1)
				}
				if err := visit(row); err != nil {
					return err
				}
				return failure
			}
			backend.Remove = func(string) error { return nil }
			if value, err := Run(op, Object{"at": float64(10)}, backend, nil); value != nil || !errors.Is(err, failure) {
				t.Fatal("returned a partial result after storage failure", value, err)
			}
			if op == "prune" {
				backend.Visit = func(visit func(Object) error) error {
					return visit(Object{"event": Object{"id": "one"}, "deliveredAt": float64(1)})
				}
				backend.Remove = func(string) error { return failure }
				if value, err := Run(op, Object{"at": float64(10)}, backend, nil); value != nil || !errors.Is(err, failure) {
					t.Fatal("masked receipt-removal failure", value, err)
				}
			}
		})
	}
}
