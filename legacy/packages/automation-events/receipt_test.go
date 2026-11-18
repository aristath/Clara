package events

import "testing"

func TestValidateReceiptPreservesStoredRecordRules(t *testing.T) {
	// Persisted receipts accept finite timestamps and legacy kinds, independently
	// of the stricter contract for enqueueing a new event.
	payload := Object{"id": "0007", "occurredAt": "6"}
	event := Object{"id": " 123 ", "kind": "legacy-kind", "occurredAt": "-1.5", "payload": payload}
	receipt := Object{
		"revision": "0", "event": event, "createdAt": "-2.5", "attempts": "2",
		"nextAttemptAt": "3.5", "lastError": nil, "deliveredAt": "4.5",
	}
	if err := ValidateReceipt(receipt); err != nil {
		t.Fatal(err)
	}
	for key, want := range map[string]float64{"revision": 0, "createdAt": -2.5, "attempts": 2, "nextAttemptAt": 3.5, "deliveredAt": 4.5} {
		if receipt[key] != want {
			t.Fatalf("%s was not normalized: %v", key, receipt[key])
		}
	}
	if event["occurredAt"] != -1.5 || event["id"] != " 123 " || payload["id"] != "0007" || payload["occurredAt"] != "6" {
		t.Fatal("changed opaque event data", event)
	}
	for _, key := range []string{"lastError", "deliveredAt"} {
		value := receipt[key]
		delete(receipt, key)
		if err := ValidateReceipt(receipt); err == nil {
			t.Fatal("accepted missing required field", key)
		}
		receipt[key] = value
	}
	if err := ValidateReceipt(nil); err == nil {
		t.Fatal("accepted missing receipt")
	}
}
