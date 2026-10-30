// Package calendar provides deterministic calendar calculations without storage
// or application dependencies. Unzoned date parts use UTC, never the host zone.
package calendar

import (
	"bytes"
	"encoding/json"
	"fmt"
	storage "github.com/aristath/go-storage"
	"io"
)

type Object = map[string]any
type Date struct {
	Year        *int   `json:"year,omitempty"`
	Month       *int   `json:"month,omitempty"`
	Day         *int   `json:"day,omitempty"`
	Hour        *int   `json:"hour,omitempty"`
	Minute      *int   `json:"minute,omitempty"`
	Second      *int   `json:"second,omitempty"`
	Millisecond *int   `json:"millisecond,omitempty"`
	Zone        string `json:"timeZone,omitempty"`
}
type Weekday struct {
	Type string `json:"@type"`
	Day  string `json:"day"`
	Nth  *int   `json:"nthOfPeriod,omitempty"`
}
type Rule struct {
	Type          string    `json:"@type"`
	Frequency     string    `json:"frequency"`
	Interval      int       `json:"interval,omitempty"`
	FirstDay      string    `json:"firstDayOfWeek,omitempty"`
	ByDay         []Weekday `json:"byDay,omitempty"`
	ByMonth       []string  `json:"byMonth,omitempty"`
	ByMonthDay    []int     `json:"byMonthDay,omitempty"`
	ByYearDay     []int     `json:"byYearDay,omitempty"`
	ByWeekNo      []int     `json:"byWeekNo,omitempty"`
	ByHour        []int     `json:"byHour,omitempty"`
	ByMinute      []int     `json:"byMinute,omitempty"`
	BySecond      []int     `json:"bySecond,omitempty"`
	BySetPosition []int     `json:"bySetPosition,omitempty"`
	Count         int       `json:"count,omitempty"`
	Until         string    `json:"until,omitempty"`
	RScale        string    `json:"rscale,omitempty"`
	Skip          string    `json:"skip,omitempty"`
}

// Exceptions use exact original start instants. A nil replacement cancels that
// occurrence; a replacement moves/edits it without altering the series anchor.
type Exception struct {
	OriginalStart int64  `json:"originalStart"`
	Replacement   *Event `json:"replacement,omitempty"`
}

func (e *Exception) UnmarshalJSON(data []byte) error {
	type plain Exception
	var decoded plain
	envelope := struct {
		*plain
		OriginalStart *int64 `json:"originalStart"`
	}{plain: &decoded}
	if err := Decode(data, &envelope); err != nil {
		return err
	}
	if envelope.OriginalStart == nil {
		return fmt.Errorf("exception originalStart must be an integer epoch in milliseconds")
	}
	decoded.OriginalStart = *envelope.OriginalStart
	*e = Exception(decoded)
	return nil
}

type Event struct {
	Kind            string      `json:"kind,omitempty"`
	ID              int64       `json:"id"`
	Title           string      `json:"title"`
	Description     string      `json:"description"`
	AllDay          bool        `json:"allDay"`
	Metadata        Object      `json:"metadata"`
	At              Date        `json:"at"`
	Duration        string      `json:"duration"`
	Recurrence      *Rule       `json:"recurrence"`
	InclusionRules  []Rule      `json:"inclusionRules,omitempty"`
	AdditionalDates []Date      `json:"additionalDates,omitempty"`
	ExcludedDates   []Date      `json:"excludedDates,omitempty"`
	ExclusionRules  []Rule      `json:"exclusionRules,omitempty"`
	Exceptions      []Exception `json:"exceptions,omitempty"`
}
type Occurrence struct {
	Kind          string `json:"kind,omitempty"`
	EndAt         Date   `json:"endAt"`
	OriginalStart int64  `json:"originalStartEpochMs"`
	IsException   bool   `json:"isException,omitempty"`
	ItemID        int64  `json:"itemId"`
	Title         string `json:"title"`
	Description   string `json:"description"`
	AllDay        bool   `json:"allDay"`
	Metadata      Object `json:"metadata"`
	At            Date   `json:"at"`
	SeriesAt      Date   `json:"seriesAt"`
	Duration      string `json:"duration"`
	Recurrence    *Rule  `json:"recurrence"`
	Recurring     bool   `json:"recurring"`
	Start         int64  `json:"startEpochMs"`
	End           int64  `json:"endEpochMs"`
}
type Cursor struct {
	Kind          string `json:"kind,omitempty"`
	OriginalStart int64  `json:"originalStartEpochMs"`
	Start         int64  `json:"startEpochMs"`
	ItemID        int64  `json:"itemId"`
}
type Page struct {
	Warnings    []string     `json:"warnings,omitempty"`
	Occurrences []Occurrence `json:"occurrences"`
	Next        *Cursor      `json:"nextCursor"`
}

func Decode(data []byte, target any) error {
	dec := json.NewDecoder(bytes.NewReader(data))
	if err := dec.Decode(target); err != nil {
		return err
	}
	if err := dec.Decode(new(any)); err != io.EOF {
		return fmt.Errorf("expected one JSON value")
	}
	return nil
}
func ptr(v int) *int { return &v }
func val(v *int, fallback int) int {
	if v == nil {
		return fallback
	}
	return *v
}
func (d Date) complete() bool { return d.Year != nil && d.Month != nil && d.Day != nil }

// DecodeInput normalizes understood numeric spellings in calendar fields. User
// metadata remains opaque; persisted data is read through the ordinary decoder.
func DecodeInput(data []byte, target any) error {
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.UseNumber()
	var value any
	if err := decoder.Decode(&value); err != nil {
		return err
	}
	if decoder.Decode(new(any)) != io.EOF {
		return fmt.Errorf("expected one JSON value")
	}
	normalizeCalendarNumbers(value)
	normalized, err := json.Marshal(value)
	if err != nil {
		return err
	}
	return Decode(normalized, target)
}
func normalizeCalendarNumbers(value any) {
	switch value := value.(type) {
	case map[string]any:
		for key, v := range value {
			switch key {
			case "metadata", "payload":
				continue
   case "allDay","inclusive","descending","startsOnly","anchorOnly","requireComplete":value[key]=storage.Bool(v)
			case "id", "itemId", "interval", "count", "nthOfPeriod", "originalStart", "modifiedAt", "instant", "limit", "fromMs", "toMs", "startEpochMs", "originalStartEpochMs":
				value[key] = storage.Number(v)
			case "byMonthDay", "byYearDay", "byWeekNo", "byHour", "byMinute", "bySecond", "bySetPosition":
				if values, ok := v.([]any); ok {
					for i, n := range values {
						values[i] = storage.Number(n)
					}
				}
			default:
				normalizeCalendarNumbers(v)
			}
		}
	case []any:
		for _, v := range value {
			normalizeCalendarNumbers(v)
		}
	}
}
