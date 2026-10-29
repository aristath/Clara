package calendar

import (
	"context"
	"fmt"
	"slices"
	"strconv"
	"strings"
	"time"

	rrule "github.com/teambition/rrule-go"
)

var frequencies = map[string]rrule.Frequency{"yearly": rrule.YEARLY, "monthly": rrule.MONTHLY, "weekly": rrule.WEEKLY, "daily": rrule.DAILY, "hourly": rrule.HOURLY, "minutely": rrule.MINUTELY, "secondly": rrule.SECONDLY}
var weekdays = map[string]rrule.Weekday{"mo": rrule.MO, "tu": rrule.TU, "we": rrule.WE, "th": rrule.TH, "fr": rrule.FR, "sa": rrule.SA, "su": rrule.SU}

func (r *Rule) UnmarshalJSON(data []byte) error {
	type plain Rule
	var value plain
	if err := Decode(data, &value); err != nil {
		return err
	}
	value.Type = "RecurrenceRule"
	value.Frequency = strings.ToLower(strings.TrimSpace(value.Frequency))
	value.FirstDay = strings.ToLower(strings.TrimSpace(value.FirstDay))
	for i := range value.ByDay {
		value.ByDay[i].Type = "NDay"
		value.ByDay[i].Day = strings.ToLower(strings.TrimSpace(value.ByDay[i].Day))
	}
	for i, month := range value.ByMonth {
		if n, err := strconv.Atoi(strings.TrimSpace(month)); err == nil {
			value.ByMonth[i] = strconv.Itoa(n)
		}
	}
	*r = Rule(value)
	return r.Validate()
}
func (r Rule) Validate() error {
	if r.Type != "RecurrenceRule" {
		return fmt.Errorf("recurrence @type must be RecurrenceRule")
	}
	if _, ok := frequencies[r.Frequency]; !ok {
		return fmt.Errorf("unsupported recurrence frequency %q", r.Frequency)
	}
	if r.Interval < 0 || r.Count < 0 {
		return fmt.Errorf("recurrence interval/count must be positive")
	}
	if r.FirstDay != "" {
		if _, ok := weekdays[r.FirstDay]; !ok {
			return fmt.Errorf("invalid firstDayOfWeek")
		}
	}
	if r.RScale != "" && r.RScale != "gregorian" {
		return fmt.Errorf("only gregorian rscale is supported")
	}
	if r.Skip != "" && r.Skip != "omit" {
		return fmt.Errorf("only skip=omit is supported")
	}
	for _, d := range r.ByDay {
		if d.Type != "NDay" {
			return fmt.Errorf("weekday @type must be NDay")
		}
		if _, ok := weekdays[d.Day]; !ok {
			return fmt.Errorf("invalid weekday %q", d.Day)
		}
		if d.Nth != nil && (*d.Nth == 0 || *d.Nth < -53 || *d.Nth > 53) {
			return fmt.Errorf("nthOfPeriod must be nonzero between -53 and 53")
		}
	}
	for _, m := range r.ByMonth {
		n, err := strconv.Atoi(m)
		if err != nil || n < 1 || n > 12 || strconv.Itoa(n) != m {
			return fmt.Errorf("byMonth must contain month strings 1 through 12")
		}
	}
	for _, f := range []struct {
		name     string
		values   []int
		min, max int
		nonzero  bool
	}{
		{"byMonthDay", r.ByMonthDay, -31, 31, true}, {"byYearDay", r.ByYearDay, -366, 366, true},
		{"byWeekNo", r.ByWeekNo, -53, 53, true}, {"byHour", r.ByHour, 0, 23, false},
		{"byMinute", r.ByMinute, 0, 59, false}, {"bySecond", r.BySecond, 0, 60, false}, {"bySetPosition", r.BySetPosition, -366, 366, true},
	} {
		for _, n := range f.values {
			if n < f.min || n > f.max || (f.nonzero && n == 0) {
				return fmt.Errorf("invalid recurrence.%s value %d", f.name, n)
			}
		}
	}
	if r.Until != "" {
		if _, err := parseUntil(r.Until); err != nil {
			return err
		}
	}
	return nil
}
func parseUntil(value string) (time.Time, error) {
	d, err := parseDate(value)
	if err != nil {
		return time.Time{}, err
	}
	if d.Hour == nil {
		d.Hour, d.Minute, d.Second = ptr(23), ptr(59), ptr(59)
	}
	return wallDate(d, val(d.Year, 2000))
}
func (r Rule) options(anchor time.Time) (rrule.ROption, error) {
	if err := r.Validate(); err != nil {
		return rrule.ROption{}, err
	}
	o := rrule.ROption{Freq: frequencies[r.Frequency], Dtstart: anchor, Interval: r.Interval, Count: r.Count,
		Bysetpos: r.BySetPosition, Bymonthday: r.ByMonthDay, Byyearday: r.ByYearDay, Byweekno: r.ByWeekNo,
		Byhour: r.ByHour, Byminute: r.ByMinute, Bysecond: r.BySecond, Until: time.Date(9999, 12, 31, 23, 59, 59, 0, time.UTC)}
	if o.Interval == 0 {
		o.Interval = 1
	}
	// Intervals beyond the library's entire year 1..9999 domain cannot produce
	// a second period. Bound only that arithmetic to avoid integer overflow.
	maxSeconds := time.Date(10000, 1, 1, 0, 0, 0, 0, time.UTC).Unix() - time.Date(1, 1, 1, 0, 0, 0, 0, time.UTC).Unix()
	maxPeriods := map[rrule.Frequency]int64{rrule.YEARLY: 9999, rrule.MONTHLY: 9999 * 12, rrule.WEEKLY: maxSeconds/604800 + 1, rrule.DAILY: maxSeconds/86400 + 1, rrule.HOURLY: maxSeconds/3600 + 1, rrule.MINUTELY: maxSeconds/60 + 1, rrule.SECONDLY: maxSeconds + 1}
	o.Interval = min(o.Interval, int(maxPeriods[o.Freq]))
	// RFC 5545 3.3.5 maps leap second 60 to 59 on clocks without leap seconds.
	o.Bysecond = slices.Clone(r.BySecond)
	for i, second := range o.Bysecond {
		if second == 60 {
			o.Bysecond[i] = 59
		}
	}
	slices.Sort(o.Bysecond)
	o.Bysecond = slices.Compact(o.Bysecond)
	if r.Until != "" {
		o.Until, _ = parseUntil(r.Until)
	}
	if r.FirstDay != "" {
		o.Wkst = weekdays[r.FirstDay]
	}
	for _, d := range r.ByDay {
		w := weekdays[d.Day]
		if d.Nth != nil {
			w = w.Nth(*d.Nth)
		}
		o.Byweekday = append(o.Byweekday, w)
	}
	for _, m := range r.ByMonth {
		n, _ := strconv.Atoi(m)
		o.Bymonth = append(o.Bymonth, n)
	}
	return o, nil
}
func wallDate(d Date, year int) (time.Time, error) {
	copy := d
	copy.Zone = ""
	if copy.Year == nil {
		copy.Year = ptr(year)
	}
	return copy.Time(false)
}
func validateAnchor(at Date, r *Rule) error {
	if err := at.Validate(); err != nil {
		return err
	}
	if r == nil {
		return nil
	}
	if err := r.Validate(); err != nil {
		return err
	}
	if at.complete() {
		return nil
	}
	if at.Year == nil && at.Month != nil && at.Day != nil && r.Frequency == "yearly" && r.Interval <= 1 && r.Count == 0 && r.Until == "" &&
		len(r.ByDay)+len(r.ByMonth)+len(r.ByMonthDay)+len(r.ByYearDay)+len(r.ByWeekNo)+len(r.BySetPosition) == 0 {
		return nil
	}
	return fmt.Errorf("recurrence requires a complete date unless it is a simple yearly month/day rule")
}

type nextTime func() (time.Time, bool, error)

// ruleIterator runs recurrence arithmetic on wall dates in UTC, then explicitly
// resolves each candidate in its zone. Invalid DST wall times are omitted.
func ruleIterator(ctx context.Context, at Date, r Rule, from time.Time) (nextTime, error) {
	concrete, err := concreteAnchor(at, from)
	if err != nil {
		return nil, err
	}
	anchor, err := wallDate(concrete, *concrete.Year)
	if err != nil {
		return nil, err
	}
	o, err := r.options(anchor)
	if err != nil {
		return nil, err
	}
	// Explicit defaults preserve the original anchor when seeking into a later
	// recurrence period. Counted rules retain their anchor so count is exact.
	if o.Count == 0 {
		if len(o.Byweekno)+len(o.Byyearday)+len(o.Bymonthday)+len(o.Byweekday) == 0 {
			switch o.Freq {
			case rrule.YEARLY:
				if len(o.Bymonth) == 0 {
					o.Bymonth = []int{int(anchor.Month())}
				}
				o.Bymonthday = []int{anchor.Day()}
			case rrule.MONTHLY:
				o.Bymonthday = []int{anchor.Day()}
			case rrule.WEEKLY:
				o.Byweekday = []rrule.Weekday{weekdays[[]string{"su", "mo", "tu", "we", "th", "fr", "sa"}[anchor.Weekday()]]}
			}
		}
		if o.Freq < rrule.HOURLY && len(o.Byhour) == 0 {
			o.Byhour = []int{anchor.Hour()}
		}
		if o.Freq < rrule.MINUTELY && len(o.Byminute) == 0 {
			o.Byminute = []int{anchor.Minute()}
		}
		if o.Freq < rrule.SECONDLY && len(o.Bysecond) == 0 {
			o.Bysecond = []int{anchor.Second()}
		}
		loc, _ := at.location()
		local := from.In(loc)
		target := time.Date(local.Year(), local.Month(), local.Day(), local.Hour(), local.Minute(), local.Second(), 0, time.UTC)
		o.Dtstart = seekPeriod(anchor, target, o.Freq, o.Interval)
	}
	// NewRRule checks for an omitted DTSTART before truncating to seconds.
	// A nanosecond distinguishes the valid year-one instant from an omitted start.
	if o.Dtstart.IsZero() {
		o.Dtstart = o.Dtstart.Add(time.Nanosecond)
	}
	remaining := r.Count
	// COUNT applies to valid occurrences, not nonexistent DST wall times.
	// Simple UTC intervals can also seek without enumerating their whole history.
	if r.Count > 0 && (at.Zone == "" || at.Zone == "UTC") && o.Freq >= rrule.WEEKLY &&
		len(r.ByDay)+len(r.ByMonth)+len(r.ByMonthDay)+len(r.ByYearDay)+len(r.ByWeekNo)+len(r.ByHour)+len(r.ByMinute)+len(r.BySecond)+len(r.BySetPosition) == 0 {
		units := map[rrule.Frequency]int64{rrule.WEEKLY: 604800, rrule.DAILY: 86400, rrule.HOURLY: 3600, rrule.MINUTELY: 60, rrule.SECONDLY: 1}
		sought := seekPeriod(anchor, from.UTC(), o.Freq, o.Interval)
		step := units[o.Freq] * int64(o.Interval)
		if step > 0 {
			skipped := (sought.Unix() - anchor.Unix()) / step
			if skipped >= int64(remaining) {
				return func() (time.Time, bool, error) { return time.Time{}, false, nil }, nil
			}
			remaining -= int(skipped)
			o.Dtstart = sought
			if o.Dtstart.IsZero() {
				o.Dtstart = o.Dtstart.Add(time.Nanosecond)
			}
		}
	}
	o.Count = 0
	rr, err := rrule.NewRRule(o)
	if err != nil {
		return nil, err
	}
	next := rr.Iterator()
	loc, _ := at.location()
	return func() (time.Time, bool, error) {
		for {
			if err := ctx.Err(); err != nil {
				return time.Time{}, false, err
			}
			if r.Count > 0 && remaining == 0 {
				return time.Time{}, false, nil
			}
			wall, ok := next()
			if !ok {
				return time.Time{}, false, nil
			}
			wall = wall.Add(time.Duration(val(at.Millisecond, 0)) * time.Millisecond)
			if wall.Before(anchor) {
				continue
			}
			if r.Until != "" {
				until, _ := parseUntil(r.Until)
				if wall.After(until) {
					return time.Time{}, false, nil
				}
			}
			instant, err := resolveWall(wall, loc, false)
			if err != nil {
				continue
			}
			if r.Count > 0 {
				remaining--
			}
			if instant.Before(from) {
				continue
			}
			return instant, true, nil
		}
	}, nil
}
func seekPeriod(anchor, target time.Time, freq rrule.Frequency, interval int) time.Time {
	if !target.After(anchor) {
		return anchor
	}
	var n int
	switch freq {
	case rrule.YEARLY:
		n = (target.Year()-anchor.Year())/interval - 1
		if n > 0 {
			return time.Date(anchor.Year()+n*interval, 1, 1, 0, 0, 0, 0, time.UTC)
		}
	case rrule.MONTHLY:
		n = ((target.Year()-anchor.Year())*12+int(target.Month()-anchor.Month()))/interval - 1
		if n > 0 {
			return time.Date(anchor.Year(), anchor.Month()+time.Month(n*interval), 1, 0, 0, 0, 0, time.UTC)
		}
	default:
		unit := time.Second
		switch freq {
		case rrule.WEEKLY:
			unit = 7 * 24 * time.Hour
		case rrule.DAILY:
			unit = 24 * time.Hour
		case rrule.HOURLY:
			unit = time.Hour
		case rrule.MINUTELY:
			unit = time.Minute
		}
		seconds := int64(unit / time.Second)
		if int64(interval) > (1<<63-1)/seconds {
			return anchor
		}
		step := seconds * int64(interval)
		n = int((target.Unix()-anchor.Unix())/step) - 1
		if n > 0 {
			return time.Unix(anchor.Unix()+int64(n)*step, 0).UTC()
		}

	}
	return anchor
}

// A yearless annual date has no invented birth year. Pick an iteration anchor
// near the requested range; the first leap day after year one is also valid.
func concreteAnchor(at Date, from time.Time) (Date, error) {
	if at.Year != nil {
		return at, nil
	}
	loc, err := at.location()
	if err != nil {
		return at, err
	}
	year := min(9999, max(1, from.In(loc).Year()))
	valid := func(y int) bool {
		return at.Month != nil && at.Day != nil && time.Date(y, time.Month(*at.Month), *at.Day, 0, 0, 0, 0, time.UTC).Day() == *at.Day
	}
	for y := year; y >= 1; y-- {
		if valid(y) {
			at.Year = ptr(y)
			return at, nil
		}
	}
	for y := year + 1; y <= 9999; y++ {
		if valid(y) {
			at.Year = ptr(y)
			return at, nil
		}
	}
	return at, fmt.Errorf("date has no valid occurrence in the supported calendar")
}
