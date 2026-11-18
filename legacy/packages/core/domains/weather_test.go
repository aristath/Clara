package domains

import (
	"context"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	mcp "github.com/aristath/go-mcp-client"
	j "github.com/aristath/go-storage/jsonvalue"
)

func TestWeatherUsesCurrentUTCObservationAndOneSafeLine(t *testing.T) {
	stamp := "2026-11-12T13:00:00"
	result := weatherResult(mcp.Result{TextParts: []string{string(j.Encode(j.New("time", stamp, "temperature_c", 14, "weather_description", "Overcast\n\rclouds")))}})
	if result.line != "14°C, Overcast clouds" || !result.at.Equal(time.Date(2026, 11, 12, 13, 0, 0, 0, time.UTC)) {
		t.Fatal(result)
	}
	for _, bad := range []mcp.Result{{IsError: true}, {TextParts: []string{"Not JSON"}}, {TextParts: []string{`{"error":"offline"}`}}, {TextParts: []string{`{"time":"invalid","temperature_c":12,"weather_description":"cloudy"}`}}} {
		if value := weatherResult(bad); value.line != "" {
			t.Fatal("Invalid weather escaped into context", value)
		}
	}
}

func TestWeatherCoalescesExpiresAndRetriesWithoutServingStaleObservations(t *testing.T) {
	now := time.Now()
	var calls atomic.Int32
	release := make(chan struct{})
	cache := &roomWeather{now: func() time.Time { return now }, load: func(context.Context) weatherObservation {
		if calls.Add(1) == 1 {
			<-release
			return weatherObservation{"14°C, overcast", now}
		}
		return weatherObservation{}
	}}
	var group sync.WaitGroup
	for range 20 {
		group.Go(func() {
			if value := cache.current(t.Context()); value != "14°C, overcast" {
				t.Errorf("Coalesced lookup lost result: %q", value)
			}
		})
	}
	for calls.Load() == 0 {
		time.Sleep(time.Millisecond)
	}
	close(release)
	group.Wait()
	if calls.Load() != 1 {
		t.Fatal("Lookup was not coalesced", calls.Load())
	}
	now = now.Add(10*time.Minute + time.Millisecond)
	if value := cache.current(t.Context()); value != "" {
		t.Fatal("Expired weather served on provider failure", value)
	}
	cache.current(t.Context())
	if calls.Load() != 2 {
		t.Fatal("Failure was not throttled", calls.Load())
	}
	now = now.Add(time.Minute + time.Millisecond)
	cache.current(t.Context())
	if calls.Load() != 3 {
		t.Fatal("Provider did not recover its retry opportunity", calls.Load())
	}
}

func TestWeatherBoundsHungProviderAndRejectsLateOrOutOfWindowObservations(t *testing.T) {
	var cancelled atomic.Bool
	cache := &roomWeather{now: time.Now, load: func(ctx context.Context) weatherObservation {
		<-ctx.Done()
		cancelled.Store(true)
		return weatherObservation{"late", time.Now()}
	}}
	started := time.Now()
	if line := cache.current(t.Context()); line != "" || !cancelled.Load() || time.Since(started) > 3*time.Second {
		t.Fatal("Weather timeout accepted a late result", line)
	}
	now := time.Now()
	for _, offset := range []time.Duration{-76 * time.Minute, 61 * time.Minute} {
		cache := &roomWeather{now: func() time.Time { return now }, load: func(context.Context) weatherObservation { return weatherObservation{"invalid", now.Add(offset)} }}
		if line := cache.current(t.Context()); line != "" {
			t.Fatal("Observation outside freshness window accepted", offset)
		}
	}
	boundary := &roomWeather{now: func() time.Time { return now }, load: func(context.Context) weatherObservation {
		return weatherObservation{"boundary", now.Add(-75 * time.Minute)}
	}}
	if line := boundary.current(t.Context()); line != "boundary" {
		t.Fatal("Supported boundary observation rejected", line)
	}
	if line := boundary.current(t.Context()); line != "" {
		t.Fatal("Boundary observation retained past its validity", line)
	}
}
