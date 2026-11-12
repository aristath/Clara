package domains

import (
	"context"
	"math"
	"regexp"
	"sync"
	"time"

	mcp "github.com/aristath/go-mcp-client"
	j "github.com/aristath/go-storage/jsonvalue"
)

type weatherObservation struct {
	line string
	at   time.Time
}
type weatherLookup struct {
	done chan struct{}
	line string
}

type roomWeather struct {
	sync.Mutex
	load                func(context.Context) weatherObservation
	now                 func() time.Time
	line                string
	validUntil, retryAt time.Time
	pending             *weatherLookup
}

func (w *roomWeather) current(ctx context.Context) string {
	if ctx.Err() != nil {
		return ""
	}
	w.Lock()
	now := w.now()
	if now.Before(w.validUntil) {
		line := w.line
		w.Unlock()
		return line
	}
	if w.pending == nil {
		if now.Before(w.retryAt) {
			w.Unlock()
			return ""
		}
		w.pending = &weatherLookup{done: make(chan struct{})}
		go w.refresh(w.pending)
	}
	pending := w.pending
	w.Unlock()
	select {
	case <-ctx.Done():
		return ""
	case <-pending.done:
	}
	return pending.line
}

func (w *roomWeather) refresh(pending *weatherLookup) {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	observation := w.load(ctx)
	w.Lock()
	defer w.Unlock()
	now := w.now()
	if ctx.Err() == nil && observation.line != "" && !observation.at.Before(now.Add(-75*time.Minute)) && !observation.at.After(now.Add(time.Hour)) {
		w.line = observation.line
		pending.line = observation.line
		w.validUntil = now.Add(10 * time.Minute)
		if expires := observation.at.Add(75 * time.Minute); expires.Before(w.validUntil) {
			w.validUntil = expires
		}
	}
	w.retryAt = now.Add(time.Minute)
	close(pending.done)
	w.pending = nil
}

var weatherZone = regexp.MustCompile(`[Zz]|[+-]\d\d:\d\d$`)
var weatherNewlines = regexp.MustCompile(`[\r\n]+`)

func weatherResult(result mcp.Result) weatherObservation {
	if result.IsError {
		return weatherObservation{}
	}
	for _, text := range result.TextParts {
		value, err := j.Decode([]byte(text))
		if err != nil {
			return weatherObservation{}
		}
		data := objectValue(value)
		temperature, valid := data.Get("temperature_c").(float64)
		description, described := data.Get("weather_description").(string)
		stamp, dated := data.Get("time").(string)
		if truthy(data.Get("error")) || !valid || math.IsNaN(temperature) || math.IsInf(temperature, 0) || !described || !dated {
			continue
		}
		if !weatherZone.MatchString(stamp) {
			stamp += "Z"
		}
		dates, err := resolvePresenceDates([]any{stamp}, nil)
		if err != nil {
			continue
		}
		milliseconds, ok := objectValue(dates.Get(stamp)).Get("at").(float64)
		description = j.Trim(weatherNewlines.ReplaceAllString(description, " "))
		if !ok || math.IsNaN(milliseconds) || math.IsInf(milliseconds, 0) || description == "" {
			continue
		}
		return weatherObservation{j.String(temperature) + "°C, " + description, time.UnixMilli(int64(milliseconds))}
	}
	return weatherObservation{}
}

// Weather shares the actual native MCP generation and remains coalesced across
// Core replacement. Retired connection generations own no lingering cache.
func (p *ExecutionProvider) roomWeather(ctx context.Context, handle *j.Object) any {
	generation := stringValue(handle.Get("generation"))
	known := map[string]bool{}
	for _, entry := range p.mcp.Pool.State().Generations {
		known[entry.ID] = true
	}
	p.mu.Lock()
	if p.weather == nil {
		p.weather = map[string]*roomWeather{}
	}
	for id := range p.weather {
		if !known[id] {
			delete(p.weather, id)
		}
	}
	cache := p.weather[generation]
	if cache == nil {
		cache = &roomWeather{now: time.Now, load: func(ctx context.Context) weatherObservation {
			result, err := p.mcp.Pool.Call(ctx, generation, "get_weather_details", j.Encode(j.New("city", "Corinth", "include_forecast", false)))
			if err != nil {
				return weatherObservation{}
			}
			return weatherResult(result)
		}}
		p.weather[generation] = cache
	}
	p.mu.Unlock()
	if line := cache.current(ctx); line != "" {
		return line
	}
	return nil
}
