package domains

import (
	"context"
	"math"
	"os"
	"testing"
	"time"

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

func TestNativePresenceDateCodecMatchesIndependentNodePredecessor(t *testing.T) {
	data, err := os.ReadFile("testdata/presence-date-codec-predecessor.json")
	if err != nil {
		t.Fatal(err)
	}
	captured, err := j.Decode(data)
	if err != nil {
		t.Fatal(err)
	}
	originalZone := time.Local
	defer func() { time.Local = originalZone }()
	for _, value := range values(captured) {
		capture := objectValue(value)
		t.Run(stringValue(capture.Get("timeZone")), func(t *testing.T) {
			if capture.Get("node") != "v24.22.2" || capture.Get("predecessor") != "7060c695f89bdbfe143c9f084e9a901a92f9f4a9" || len(values(capture.Get("dates"))) != 99 {
				t.Fatal("date codec capture provenance changed")
			}
			time.Local, err = time.LoadLocation(stringValue(capture.Get("timeZone")))
			if err != nil {
				t.Fatal(err)
			}
			known := objectValue(capture.Get("known"))
			before := string(j.Encode(known))
			actual, err := resolvePresenceDates(values(capture.Get("dates")), known)
			if err != nil {
				t.Fatal(err)
			}
			for _, key := range actual.Keys() {
				row := objectValue(actual.Get(key))
				if at, ok := row.Get("at").(float64); ok && math.IsNaN(at) {
					// JSON.stringify in the independent capture encodes NaN as null.
					row.Set("at", nil)
				}
			}
			if string(j.Encode(actual)) != string(j.Encode(capture.Get("result"))) {
				want := objectValue(capture.Get("result"))
				for _, key := range actual.Keys() {
					if !j.DeepEqual(actual.Get(key), want.Get(key)) {
						t.Errorf("date %q: got %s want %s", key, j.Encode(actual.Get(key)), j.Encode(want.Get(key)))
					}
				}
				t.Error("original date values or locale ordering changed")
			}
			if string(j.Encode(known)) != before {
				t.Fatal("resolving later dates mutated an accepted codec")
			}
		})
	}
}
