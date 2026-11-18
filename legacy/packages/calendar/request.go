package calendar

import (
	"context"
	"encoding/json"
	"fmt"
	storage "github.com/aristath/go-storage"
	"time"
)

type Config struct {
	TimeZone         string `json:"timeZone"`
	Sync             any    `json:"sync,omitempty"`
	MaxRequestBytes  int64  `json:"maxRequestBytes"`
	MaxResponseBytes int64  `json:"maxResponseBytes"`
	PageSize         int    `json:"pageSize"`
}

func LoadConfig(path string) (Config, error) {
	var c Config
	data, err := storage.ReadFile(path)
	if err != nil {
		return c, err
	}
	if err = Decode(data, &c); err != nil {
		return c, err
	}
	if c.MaxRequestBytes < 1 || c.MaxResponseBytes < 1 || c.PageSize < 1 {
		return c, fmt.Errorf("calendar config requires positive byte safeguards and pageSize")
	}
	if c.TimeZone == "" {
		return c, fmt.Errorf("calendar config requires timeZone")
	}
	loc, err := location(c.TimeZone)
	if err != nil {
		return c, err
	}
	c.TimeZone = loc.String()
	return c, nil
}

type Request struct {
	Components        []string `json:"components,omitempty"`
	BeforeComponents  []string `json:"beforeComponents,omitempty"`
	DesiredComponents []string `json:"desiredComponents,omitempty"`
	UID               string   `json:"uid,omitempty"`
	ModifiedAt        int64    `json:"modifiedAt,omitempty"`
	zone              string
	Operation         string  `json:"operation"`
	Event             *Event  `json:"event,omitempty"`
	Events            []Event `json:"events,omitempty"`
	AllDay            bool    `json:"allDay,omitempty"`
	Rule              *Rule   `json:"rule,omitempty"`
	At                *Date   `json:"at,omitempty"`
	Dates             []Date  `json:"dates,omitempty"`
	From              *Date   `json:"from,omitempty"`
	To                *Date   `json:"to,omitempty"`
	Query             *Query  `json:"query,omitempty"`
	Instant           *int64  `json:"instant,omitempty"`
	End               bool    `json:"end,omitempty"`
	Inclusive         bool    `json:"inclusive,omitempty"`
	Direction         string  `json:"direction,omitempty"`
	RequireComplete   bool    `json:"requireComplete,omitempty"`
}

func Execute(ctx context.Context, request Request) (any, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	switch request.Operation {
	case "icalWriteInProgress":
		return ICalendarWriteInProgress(request.BeforeComponents, request.DesiredComponents, request.Components, request.zone)
	case "icalDecode":
		return DecodeICalendar(request.Components, request.zone)
	case "icalEncode":
		if request.Event == nil {
			return nil, fmt.Errorf("event is required")
		}
		return EncodeICalendar(*request.Event, request.UID, request.Components, request.ModifiedAt)
	case "normalizeEvents":
		if request.Query == nil {
			return nil, fmt.Errorf("query is required")
		}
		events := []Event{}
		warnings := request.Query.Warnings
		for _, event := range request.Query.Events {
			normalized, err := NormalizeEvent(event)
			if err != nil {
				warnings = append(warnings, fmt.Sprintf("event %d: %v", event.ID, err))
				continue
			}
			events = append(events, normalized)
		}
		return Object{"events": events, "warnings": warnings}, nil
	case "bounds":
		rows := []Object{}
		for _, event := range request.Events {
			if err := ctx.Err(); err != nil {
				return nil, err
			}
			normalized, err := NormalizeEvent(event)
			if err != nil {
				return nil, err
			}
			start, err := normalized.At.Time(false)
			if err != nil {
				return nil, err
			}
			row, err := occurrence(normalized, normalized.At, start)
			if err != nil {
				return nil, err
			}
			end := time.UnixMilli(row.End).In(start.Location())
			displayEnd := end
			if normalized.AllDay && end.After(start) && end.Hour() == 0 && end.Minute() == 0 && end.Second() == 0 && end.Nanosecond() == 0 {
				displayEnd = end.AddDate(0, 0, -1)
			}
			rows = append(rows, Object{"at": normalized.At, "startEpochMs": row.Start, "endEpochMs": row.End, "endAt": dateFrom(end, normalized.At), "displayEndAt": dateFrom(displayEnd, normalized.At), "duration": normalized.Duration})
		}
		return rows, nil
	case "durationBetween":
		if request.From == nil || request.To == nil {
			return nil, fmt.Errorf("from and to are required")
		}
		if err := request.From.Validate(); err != nil {
			return nil, err
		}
		if err := request.To.Validate(); err != nil {
			return nil, err
		}
		start, err := request.From.Time(false)
		if err != nil {
			return nil, err
		}
		end, err := request.To.Time(false)
		if err != nil {
			return nil, err
		}
		if end.Before(start) {
			return nil, fmt.Errorf("end must not precede start")
		}
		if request.AllDay {
			a, _ := wallDate(*request.From, *request.From.Year)
			b, _ := wallDate(*request.To, *request.To.Year)
			days := int((b.Unix()-a.Unix())/86400) + 1
			return Object{"duration": durationParts{days: days}.String()}, nil
		}
		delta := end.UnixMilli() - start.UnixMilli()
		seconds := int((delta + 500) / 1000)
		return Object{"duration": durationParts{hours: seconds / 3600, minutes: seconds % 3600 / 60, seconds: seconds % 60}.String()}, nil
	case "normalizeEvent":
		if request.Event == nil {
			return nil, fmt.Errorf("event is required")
		}
		return NormalizeEvent(*request.Event)
	case "normalizeDate":
		if request.At == nil {
			return nil, fmt.Errorf("at is required")
		}
		if err := validateAnchor(*request.At, request.Rule); err != nil {
			return nil, err
		}
		if request.RequireComplete && !request.At.complete() {
			return nil, fmt.Errorf("date must include year, month, and day")
		}
		return Object{"at": request.At, "recurrence": request.Rule}, nil
	case "dates":
		rows := []Object{}
		for _, at := range request.Dates {
			if err := ctx.Err(); err != nil {
				return nil, err
			}
			if err := at.Validate(); err != nil {
				return nil, err
			}
			t, err := at.Time(request.End)
			if err != nil {
				return nil, err
			}
			rows = append(rows, Object{"at": at, "epochMs": t.UnixMilli()})
		}
		return rows, nil
	case "query":
		if request.Query == nil {
			return nil, fmt.Errorf("query is required")
		}
		if request.From != nil || request.To != nil {
			if request.From == nil || request.To == nil {
				return nil, fmt.Errorf("from and to are required")
			}
			if err := request.From.Validate(); err != nil {
				return nil, err
			}
			if err := request.To.Validate(); err != nil {
				return nil, err
			}
			from, err := request.From.Time(false)
			if err != nil {
				return nil, err
			}
			to, err := request.To.Time(true)
			if err != nil {
				return nil, err
			}
			request.Query.From = from.UnixMilli()
			request.Query.To = to.UnixMilli()
		}
		return Occurrences(ctx, *request.Query)
	case "adjacent":
		if request.At == nil || request.Rule == nil {
			return nil, fmt.Errorf("at and rule are required")
		}
		var instant int64
		if request.Instant != nil {
			instant = *request.Instant
		} else {
			anchor, err := request.At.Time(false)
			if err != nil {
				return nil, err
			}
			instant = anchor.UnixMilli()
		}
		return Adjacent(ctx, *request.At, *request.Rule, instant, request.Inclusive, request.Direction)
	default:
		return nil, fmt.Errorf("unknown calendar operation %q", request.Operation)
	}
}

// ResponseBytes is shared by the CLI and its tests; JSON null is a valid result.
func ResponseBytes(ctx context.Context, data []byte, config Config) ([]byte, error) {
	return EvaluateJSON(ctx, data, config, Evaluate)
}

// EvaluateJSON is the shared JSON boundary for native callers and the CLI.
// The evaluator parameter preserves owner fault/cancellation tests without
// duplicating conversion or byte safeguards in each caller.
func EvaluateJSON(ctx context.Context, data []byte, config Config, evaluate func(context.Context, Request, Config) (any, error)) ([]byte, error) {
	if config.MaxRequestBytes > 0 && int64(len(data)) > config.MaxRequestBytes {
		return nil, fmt.Errorf("Calendar request exceeds configured byte safeguard")
	}
	var request Request
	if err := DecodeInput(data, &request); err != nil {
		return nil, err
	}
	result, err := evaluate(ctx, request, config)
	if err != nil {
		return nil, err
	}
	output, err := json.Marshal(result)
	if err != nil {
		return nil, err
	}
	if config.MaxResponseBytes > 0 && int64(len(output)) > config.MaxResponseBytes {
		return nil, fmt.Errorf("Calendar response exceeds configured byte safeguard")
	}
	return output, nil
}

// Evaluate applies application configuration to a typed Go request. The CLI
// encodes its result; Go callers use it directly.
func Evaluate(ctx context.Context, request Request, config Config) (any, error) {
	request.zone = config.TimeZone
	if err := request.inZone(config.TimeZone); err != nil {
		return nil, err
	}
	if request.Query != nil {
		request.Query.MaxBytes = int(config.MaxResponseBytes)
		if request.Query.Limit == 0 {
			request.Query.Limit = config.PageSize
		}
	}
	result, err := Execute(ctx, request)
	if err != nil {
		return nil, err
	}
	if page, ok := result.(Page); ok {
		for i := range page.Occurrences {
			row := &page.Occurrences[i]
			for _, d := range []*Date{&row.At, &row.EndAt, &row.SeriesAt} {
				if row.AllDay {
					d.Zone = config.TimeZone
				} else {
					converted, err := d.inZone(config.TimeZone)
					if err != nil {
						return nil, err
					}
					*d = converted
				}
			}
		}
		result = page
	}
	return result, nil
}

func (r *Rule) inZone(zone string) error {
	if r == nil || r.Until == "" {
		return nil
	}
	d, err := parseDate(r.Until)
	if err != nil {
		return err
	}
	if d.Hour == nil {
		d.Hour, d.Minute, d.Second = ptr(23), ptr(59), ptr(59)
	}
	d, err = d.inZone(zone)
	if err != nil {
		return err
	}
	w, err := wallDate(d, val(d.Year, 2000))
	if err != nil {
		return err
	}
	r.Until = w.Format("2006-01-02T15:04:05")
	return nil
}
func (e *Event) inZone(zone string) error {
	var err error
	// Recurrence belongs to its source wall clock. Converting only DTSTART
	// changes weekday filters, UNTIL and future DST behavior. Display/query
	// bounds still use the application's timezone.
	if e.At.Zone != "" && (e.Recurrence != nil || len(e.InclusionRules)+len(e.ExclusionRules) > 0) {
		zone = e.At.Zone
	}
	if e.AllDay {
		e.At.Zone = zone
	}
	if e.At, err = e.At.inZone(zone); err != nil {
		return err
	}
	if err = e.Recurrence.inZone(zone); err != nil {
		return err
	}
	for _, rules := range [][]Rule{e.InclusionRules, e.ExclusionRules} {
		for i := range rules {
			if err = rules[i].inZone(zone); err != nil {
				return err
			}
		}
	}
	for _, dates := range [][]Date{e.AdditionalDates, e.ExcludedDates} {
		for i := range dates {
			if dates[i], err = dates[i].inZone(zone); err != nil {
				return err
			}
		}
	}
	for i := range e.Exceptions {
		if replacement := e.Exceptions[i].Replacement; replacement != nil {
			if err = replacement.inZone(zone); err != nil {
				return err
			}
		}
	}
	return nil
}
func (r *Request) inZone(zone string) error {
	for _, d := range []*Date{r.At, r.From, r.To} {
		if d != nil {
			value, err := d.inZone(zone)
			if err != nil {
				return err
			}
			*d = value
		}
	}
	if err := r.Rule.inZone(zone); err != nil {
		return err
	}
	for i := range r.Dates {
		value, err := r.Dates[i].inZone(zone)
		if err != nil {
			return err
		}
		r.Dates[i] = value
	}
	if r.Event != nil {
		if err := r.Event.inZone(zone); err != nil {
			return err
		}
	}
	for i := range r.Events {
		if err := r.Events[i].inZone(zone); err != nil {
			return err
		}
	}
	if r.Query != nil {
		events := []Event{}
		for _, event := range r.Query.Events {
			if err := event.inZone(zone); err != nil {
				r.Query.Warnings = append(r.Query.Warnings, fmt.Sprintf("calendar item %d: %v", event.ID, err))
				continue
			}
			events = append(events, event)
		}
		r.Query.Events = events
	}
	return nil
}
