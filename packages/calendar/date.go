package calendar

import (
	"encoding/json"
	"fmt"
	"regexp"
	"strconv"
	"strings"
	"time"
	_ "time/tzdata"
)

// Date inputs may be date parts (including numeric strings) or a common date
// string. Outputs always use date parts. Slash/dotted dates are day first.
func (d *Date) UnmarshalJSON(data []byte) error {
	var value string
	if json.Unmarshal(data, &value) == nil {
		if strings.HasPrefix(strings.TrimSpace(value), "{") && json.Valid([]byte(value)) {
			return d.UnmarshalJSON([]byte(value))
		}
		parsed, err := parseDate(value)
		if err != nil {
			return err
		}
		*d = parsed
		return nil
	}
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(data, &fields); err != nil || fields == nil {
		return fmt.Errorf("date must be date parts or a date string")
	}
	*d = Date{}
	for _, field := range []struct {
		name   string
		target **int
	}{
		{"year", &d.Year}, {"month", &d.Month}, {"day", &d.Day}, {"hour", &d.Hour},
		{"minute", &d.Minute}, {"second", &d.Second}, {"millisecond", &d.Millisecond},
	} {
		raw, ok := fields[field.name]
		if !ok || string(raw) == "null" {
			continue
		}
		var text string
		if json.Unmarshal(raw, &text) != nil {
			text = string(raw)
		}
		if strings.TrimSpace(text) == "" {
			continue
		}
		n, err := strconv.Atoi(strings.TrimSpace(text))
		if err != nil {
			return fmt.Errorf("date %s must be a number", field.name)
		}
		*field.target = ptr(n)
	}
	if raw, ok := fields["timeZone"]; ok && string(raw) != "null" {
		if err := json.Unmarshal(raw, &d.Zone); err != nil {
			return err
		}
		d.Zone = strings.TrimSpace(d.Zone)
	}
	return nil
}

func parseDate(value string) (Date, error) {
	value = strings.TrimSpace(value)
	for _, layout := range []string{
		time.RFC3339Nano, "2006-01-02 15:04:05Z07:00", "2006-01-02T15:04Z07:00",
		"2006-1-2T15:04:05", "2006-1-2T15:04", "2006-1-2 15:04:05", "2006-1-2 15:04", "2006-1-2",
		"2006/1/2 15:04", "2006/1/2", "2/1/2006 15:04", "2/1/2006", "2.1.2006 15:04", "2.1.2006",
		"2 Jan 2006 15:04", "2 January 2006 15:04", "2 Jan 2006", "2 January 2006", "January 2, 2006",
	} {
		t, err := time.Parse(layout, value)
		if err != nil {
			continue
		}
		zone := ""
		if strings.Contains(layout, "Z07:00") {
			_, offset := t.Zone()
			if offset == 0 {
				zone = "UTC"
			} else {
				zone = t.Format("-07:00")
			}
		}
		d := Date{Year: ptr(t.Year()), Month: ptr(int(t.Month())), Day: ptr(t.Day()), Zone: zone}
		if strings.Contains(layout, "15:04") {
			d.Hour, d.Minute = ptr(t.Hour()), ptr(t.Minute())
			if t.Second() != 0 {
				d.Second = ptr(t.Second())
			}
			if t.Nanosecond() != 0 {
				d.Millisecond = ptr(t.Nanosecond() / 1e6)
			}
		}
		return d, nil
	}
	return Date{}, fmt.Errorf("cannot understand date %q; use date parts or a date such as 2026-10-29 09:30", value)
}

func location(zone string) (*time.Location, error) {
	zone = strings.TrimSpace(zone)
	if zone == "" || strings.EqualFold(zone, "utc") || strings.EqualFold(zone, "gmt") {
		return time.UTC, nil
	}
	if len(zone) == 6 && (zone[0] == '+' || zone[0] == '-') && zone[3] == ':' {
		if t, err := time.Parse("-07:00", zone); err == nil {
			_, offset := t.Zone()
			return time.FixedZone(zone, offset), nil
		}
	}
	if zone == "Local" || strings.EqualFold(zone, "localtime") {
		return nil, fmt.Errorf("use the configured application time zone")
	}
	if loc, err := time.LoadLocation(zone); err == nil {
		return loc, nil
	}
	// IANA names normally capitalize each slash/underscore-separated word.
	parts := strings.FieldsFunc(strings.ToLower(zone), func(r rune) bool { return r == '/' })
	for i, part := range parts {
		words := strings.Split(part, "_")
		for j, word := range words {
			if word != "" {
				words[j] = strings.ToUpper(word[:1]) + word[1:]
			}
		}
		parts[i] = strings.Join(words, "_")
	}
	if loc, err := time.LoadLocation(strings.Join(parts, "/")); err == nil {
		return loc, nil
	}
	return nil, fmt.Errorf("invalid time zone %q", zone)
}

func (d Date) location() (*time.Location, error) {
	return location(d.Zone)
}

// inZone is the application boundary: one configured zone for every schedule.
// Explicit input zones/offsets are converted; dates without clocks stay dates.
func (d Date) inZone(zone string) (Date, error) {
	target, err := location(zone)
	if err != nil {
		return d, err
	}
	if strings.TrimSpace(d.Zone) == "" || strings.EqualFold(strings.TrimSpace(d.Zone), zone) || strings.EqualFold(d.Zone, "local") || strings.EqualFold(d.Zone, "localtime") {
		d.Zone = target.String()
	}
	if d.Hour == nil && d.Minute == nil && d.Second == nil && d.Millisecond == nil {
		d.Zone = target.String()
	}
	if err := d.Validate(); err != nil {
		return d, err
	}
	if d.complete() && (d.Hour != nil || d.Minute != nil || d.Second != nil || d.Millisecond != nil) {
		t, err := d.Time(false)
		if err != nil {
			return d, err
		}
		template := d
		template.Zone = target.String()
		return dateFrom(t.In(target), template), nil
	}
	d.Zone = target.String()
	return d, nil
}
func (d Date) Validate() error {
	for _, f := range []struct {
		name     string
		v        *int
		min, max int
	}{
		{"year", d.Year, 1, 9999}, {"month", d.Month, 1, 12}, {"day", d.Day, 1, 31},
		{"hour", d.Hour, 0, 23}, {"minute", d.Minute, 0, 59}, {"second", d.Second, 0, 59}, {"millisecond", d.Millisecond, 0, 999},
	} {
		if f.v != nil && (*f.v < f.min || *f.v > f.max) {
			return fmt.Errorf("%s must be between %d and %d", f.name, f.min, f.max)
		}
	}
	if _, err := d.location(); err != nil {
		return err
	}
	if d.Month != nil && d.Day != nil {
		y := val(d.Year, 2000)
		t := time.Date(y, time.Month(*d.Month), *d.Day, 0, 0, 0, 0, time.UTC)
		if int(t.Month()) != *d.Month || t.Day() != *d.Day {
			return fmt.Errorf("invalid calendar date")
		}
	}
	if d.complete() {
		_, err := d.Time(false)
		return err
	}
	return nil
}

// Time rejects missing/invalid dates and shifts clock-change gaps forward. Fall-back ambiguity uses
// the earlier instant consistently. End fills omitted fields with day's end.
func (d Date) Time(end bool) (time.Time, error) {
	if !d.complete() {
		return time.Time{}, fmt.Errorf("date must include year, month, and day")
	}
	h, m, s, ms := 0, 0, 0, 0
	if end {
		h, m, s, ms = 23, 59, 59, 999
	}
	wall := time.Date(*d.Year, time.Month(*d.Month), *d.Day, val(d.Hour, h), val(d.Minute, m), val(d.Second, s), val(d.Millisecond, ms)*1e6, time.UTC)
	if wall.Year() != *d.Year || int(wall.Month()) != *d.Month || wall.Day() != *d.Day {
		return time.Time{}, fmt.Errorf("invalid calendar date")
	}
	loc, err := d.location()
	if err != nil {
		return time.Time{}, err
	}
	return resolveWall(wall, loc, true)
}
func resolveWall(wall time.Time, loc *time.Location, shiftGap bool) (time.Time, error) {
	if loc == time.UTC {
		return wall, nil
	}
	// Go resolves ambiguous/nonexistent times implicitly. Inspect adjacent offsets
	// so Clara has an explicit policy rather than depending on that choice.
	offsets := map[int]bool{}
	for _, days := range []int{-2, 0, 2} {
		_, o := wall.AddDate(0, 0, days).In(loc).Zone()
		offsets[o] = true
	}
	var earliest, shifted time.Time
	found := false
	for offset := range offsets {
		candidate := wall.Add(-time.Duration(offset) * time.Second)
		local := candidate.In(loc)
		probe := time.Date(local.Year(), local.Month(), local.Day(), local.Hour(), local.Minute(), local.Second(), local.Nanosecond(), time.UTC)
		if probe.Equal(wall) && (!found || candidate.Before(earliest)) {
			earliest = candidate
			found = true
		}
		if shiftGap && probe.After(wall) && (shifted.IsZero() || candidate.Before(shifted)) {
			shifted = candidate
		}
	}
	if found {
		return earliest.In(loc), nil
	}
	if shiftGap && !shifted.IsZero() {
		return shifted.In(loc), nil
	}
	return time.Time{}, fmt.Errorf("date is not a valid local time in %s", loc)
}

// ResolveLocalTime interprets wall's clock fields in loc. Overlapping hours use
// the earlier instant; missing hours shift forward. Callers supply the location
// explicitly, including a host location without an IANA name.
func ResolveLocalTime(wall time.Time, loc *time.Location) (time.Time, error) {
	wall = time.Date(wall.Year(), wall.Month(), wall.Day(), wall.Hour(), wall.Minute(), wall.Second(), wall.Nanosecond(), time.UTC)
	return resolveWall(wall, loc, true)
}
func dateFrom(t time.Time, template Date) Date {
	loc := t.Location()
	if loc.String() != template.Zone {
		loc, _ = template.location()
	}
	t = t.In(loc)
	d := Date{Year: ptr(t.Year()), Month: ptr(int(t.Month())), Day: ptr(t.Day()), Zone: template.Zone}
	if template.Hour != nil || template.Minute != nil || template.Second != nil || template.Millisecond != nil || t.Hour() != 0 || t.Minute() != 0 || t.Second() != 0 || t.Nanosecond() != 0 {
		d.Hour = ptr(t.Hour())
		if template.Minute != nil || t.Minute() != 0 {
			d.Minute = ptr(t.Minute())
		}
		if template.Second != nil || t.Second() != 0 {
			d.Second = ptr(t.Second())
		}
		if template.Millisecond != nil || t.Nanosecond() != 0 {
			d.Millisecond = ptr(t.Nanosecond() / 1e6)
		}
	}
	return d
}

// JavaScript Date timestamps span 100 million days on either side of the epoch.
const maxDateMilliseconds int64 = 8_640_000_000_000_000

type durationParts struct{ years, months, weeks, days, hours, minutes, seconds int }

var durationPattern = regexp.MustCompile(`(?i)^P(?:(\d+)Y)?(?:(\d+)M)?(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$`)

func duration(value string) (durationParts, error) {
	var p durationParts
	if value == "" {
		return p, nil
	}
	match := durationPattern.FindStringSubmatch(strings.TrimSpace(value))
	if match == nil {
		if elapsed, err := time.ParseDuration(strings.ReplaceAll(strings.TrimSpace(value), " ", "")); err == nil && elapsed >= 0 {
			seconds := int(elapsed.Round(time.Second) / time.Second)
			return durationParts{hours: seconds / 3600, minutes: seconds % 3600 / 60, seconds: seconds % 60}, nil
		}
		return p, fmt.Errorf("duration must be an ISO 8601 duration or a duration such as 90m or 1h30m")
	}
	found := false
	for i, target := range []*int{&p.years, &p.months, &p.weeks, &p.days, &p.hours, &p.minutes, &p.seconds} {
		if match[i+1] == "" {
			continue
		}
		found = true
		n, err := strconv.ParseInt(match[i+1], 10, 64)
		if err != nil {
			return p, fmt.Errorf("duration exceeds supported date range")
		}
		maxDays := maxDateMilliseconds / 86400000 * 2
		bounds := []int64{maxDays / 365, maxDays / 28, maxDays / 7, maxDays, maxDays * 24, maxDays * 1440, maxDays * 86400}
		if n > bounds[i] {
			return p, fmt.Errorf("duration exceeds representable timestamp range")
		}
		*target = int(n)
	}
	if !found {
		return p, fmt.Errorf("duration must include a duration field")
	}
	return p, nil
}
func (p durationParts) String() string {
	var date, clock strings.Builder
	for i, n := range []int{p.years, p.months, p.weeks, p.days} {
		if n > 0 {
			fmt.Fprintf(&date, "%d%s", n, []string{"Y", "M", "W", "D"}[i])
		}
	}
	for i, n := range []int{p.hours, p.minutes, p.seconds} {
		if n > 0 {
			fmt.Fprintf(&clock, "%d%s", n, []string{"H", "M", "S"}[i])
		}
	}
	if date.Len()+clock.Len() == 0 {
		return "PT0S"
	}
	if clock.Len() > 0 {
		return "P" + date.String() + "T" + clock.String()
	}
	return "P" + date.String()
}
func (p durationParts) end(start time.Time) (time.Time, error) {
	local := start
	wall := time.Date(local.Year(), local.Month(), local.Day(), local.Hour(), local.Minute(), local.Second(), local.Nanosecond(), time.UTC)
	// Date parts are calendar arithmetic; time parts represent elapsed time.
	wall = wall.AddDate(p.years, p.months, p.weeks*7+p.days)
	end, err := resolveWall(wall, start.Location(), true)
	if err != nil {
		return time.Time{}, err
	}
	seconds := int64(p.hours)*3600 + int64(p.minutes)*60 + int64(p.seconds)

	end = end.UTC().AddDate(0, 0, int(seconds/86400)).Add(time.Duration(seconds%86400) * time.Second).In(start.Location())
	if end.Unix() > maxDateMilliseconds/1000 || end.Before(start) {
		return time.Time{}, fmt.Errorf("duration exceeds supported date range")
	}
	return end, nil
}
func (p durationParts) searchStart(from time.Time) time.Time {
	// Calendar subtraction has no time.Duration's implicit 290-year horizon.
	days := p.years*366 + p.months*31 + p.weeks*7 + p.days + 2
	start := from.UTC().AddDate(0, 0, -days)
	seconds := int64(p.hours)*3600 + int64(p.minutes)*60 + int64(p.seconds)
	return time.Unix(start.Unix()-seconds, int64(start.Nanosecond())).UTC()
}
