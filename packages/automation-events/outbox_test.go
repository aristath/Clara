package events

import (
	"errors"
	"math"
	"reflect"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestNewReceiptKeepsMapTypesAndOwnsPayload(t *testing.T) {
	text := "<>& β 🌿\u2028 \\u2028"
	nested := Object{"id": "0003", "text": text}
	input := Object{"id": " example ", "kind": "todo", "occurredAt": "3", "payload": Object{"nested": []any{nested}}}
	bounded := func(value any, max int, code string) (string, error) {
		s, ok := value.(string)
		s = j.Trim(s)
		if !ok || s == "" || len(j.CodeUnits(s)) > max {
			return "", errors.New(code)
		}
		return s, nil
	}
	receipt, err := New(input, "4", bounded)
	if err != nil {
		t.Fatal(err)
	}
	for key, want := range (Object{"revision": float64(0), "createdAt": float64(4), "attempts": float64(0), "nextAttemptAt": float64(4), "deliveredAt": nil, "lastError": nil}) {
		if got := receipt[key]; !reflect.DeepEqual(got, want) {
			t.Fatalf("%s changed type/value: %T %v; want %T %v", key, got, got, want, want)
		}
	}
	event := object(receipt["event"])
	if event == nil || event["id"] != "example" || event["occurredAt"] != float64(3) {
		t.Fatal("event map contract changed", event)
	}
	payload := object(event["payload"])
	values, ok := payload["nested"].([]any)
	if !ok || len(values) != 1 || object(values[0]) == nil {
		t.Fatal("nested map contract changed", payload)
	}
	owned := object(values[0])
	nested["text"] = "changed by caller"
	if owned["text"] != text || owned["id"] != "0003" {
		t.Fatal("payload changed or aliases the caller", owned)
	}
	owned["id"] = "changed receipt"
	if nested["id"] != "0003" {
		t.Fatal("receipt changes reached the caller", nested)
	}
}

func TestNewReceiptCanonicalizesZeroTimestamps(t *testing.T) {
	input := Object{"id": "zero", "kind": "todo", "occurredAt": "-0", "payload": Object{}}
	bounded := func(v any, _ int, _ string) (string, error) { return v.(string), nil }
	for _, createdAt := range []any{"-0", math.Copysign(0, -1)} {
		receipt, err := New(input, createdAt, bounded)
		if err != nil {
			t.Fatal(err)
		}
		for _, value := range []any{receipt["createdAt"], receipt["nextAttemptAt"], object(receipt["event"])["occurredAt"]} {
			n, ok := value.(float64)
			if !ok || n != 0 || math.Signbit(n) {
				t.Fatalf("zero timestamp changed representation: %T %v", value, value)
			}
		}
	}
}
