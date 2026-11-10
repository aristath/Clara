package domains

import (
	"context"
	"math"

	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestNativePresenceDateOutcomeRetainsKnownValuesWithoutNode(t *testing.T) {
	provider := NewExecutionProvider(t.TempDir(), nil)
	defer func() {
		if err := provider.Close(context.Background()); err != nil {
			t.Error(err)
		}
	}()
	first, second := "Fri, 06 Nov 2026 12:00:00 GMT", "Sat, 07 Nov 2026 12:00:00 GMT"
	input := physicalTestInput("presence-dates")
	objectValue(input.Get("effect")).Merge(j.New("dates", []any{first, second, first}, "known", j.New(first, j.New("at", math.NaN(), "order", 99))))
	start := j.New("command", "start", "id", "original-dates", "input", input)
	if _, err := provider.Call(t.Context(), "jobProvider", "user-1", start); err != nil {
		t.Fatal(err)
	}
	reply := waitNativePhysicalReceipt(t, provider, "original-dates")
	value := objectValue(reply.Get("value"))
	if at, ok := objectValue(value.Get(first)).Get("at").(float64); !ok || !math.IsNaN(at) || objectValue(value.Get(first)).Get("order") != float64(0) || objectValue(value.Get(second)).Get("at") != float64(1794052800000) || objectValue(value.Get(second)).Get("order") != float64(1) || len(value.Keys()) != 2 {
		t.Fatal("original codec or later date changed", string(j.Encode(reply)))
	}
	if again, err := provider.Call(t.Context(), "jobProvider", "user-1", start); err != nil || !j.DeepEqual(again, reply) {
		t.Fatal("accepted timestamp result was replaced", err)
	}
	if _, err := provider.Call(t.Context(), "jobProvider", "user-1", j.New("command", "ack", "id", "original-dates", "receipt", reply.Get("receipt"))); err != nil {
		t.Fatal(err)
	}
}
