package core

import (
	"context"
	"io"
	"math"
	"net"
	"net/http"
	"net/url"
	"path/filepath"
	"testing"
	"time"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestLegacyEffectRetainsSpecialNumbersInBothDirections(t *testing.T) {
	socket := filepath.Join(t.TempDir(), "effects.sock")
	listener, err := net.Listen("unix", socket)
	if err != nil {
		t.Fatal(err)
	}
	server := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		bytes, err := io.ReadAll(r.Body)
		if err != nil {
			t.Error(err)
			w.WriteHeader(500)
			return
		}
		value, err := j.Decode(bytes)
		if err != nil {
			t.Error(err)
			w.WriteHeader(500)
			return
		}
		request := value.(*j.Object)
		if _, err := j.DecodeSpecialNumbers(request, request.Get("numbers").([]any)); err != nil {
			t.Error(err)
			w.WriteHeader(500)
			return
		}
		safe, numbers := j.EncodeSpecialNumbers(j.New("value", request.Get("args")))
		safe.(*j.Object).Set("numbers", numbers)
		_, _ = w.Write(j.Encode(safe))
	})}
	go func() { _ = server.Serve(listener) }()
	t.Cleanup(func() { _ = server.Close() })
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	args := j.New("values", []any{math.NaN(), math.Inf(1), math.Inf(-1), math.Copysign(0, -1)}, "numbers", []any{"literal metadata"})
	value, err := CallLegacyEffect(ctx, &url.URL{Scheme: "unix", Path: socket}, "", "domainObservations", "user-1", args)
	if err != nil {
		t.Fatal(err)
	}
	result := value.(*j.Object)
	numbers := result.Get("values").([]any)
	if !math.IsNaN(numbers[0].(float64)) || !math.IsInf(numbers[1].(float64), 1) || !math.IsInf(numbers[2].(float64), -1) || !math.Signbit(numbers[3].(float64)) {
		t.Fatal("retained observation lost numeric representations")
	}
	if !j.DeepEqual(result.Get("numbers"), args.Get("numbers")) {
		t.Fatal("wire metadata replaced user data")
	}
}
