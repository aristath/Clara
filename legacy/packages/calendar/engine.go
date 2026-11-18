package calendar

import (
	"container/heap"
	"context"
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"time"
)

func NormalizeEvent(event Event) (Event, error) {
	event.Exceptions = slices.Clone(event.Exceptions)
	event.Title = strings.TrimSpace(event.Title)
	if event.Title == "" {
		return event, fmt.Errorf("title is required")
	}
	if err := validateAnchor(event.At, event.Recurrence); err != nil {
		return event, err
	}
	p, err := duration(event.Duration)
	if err != nil {
		return event, err
	}
	event.Duration = p.String()
	if event.At.complete() {
		start, _ := event.At.Time(false)
		effective := p
		if event.AllDay && effective.String() == "PT0S" {
			effective.days = 1
		}
		if _, err := effective.end(start); err != nil {
			return event, err
		}
	}
	if event.Metadata == nil {
		event.Metadata = Object{}
	}
	for _, dates := range [][]Date{event.AdditionalDates, event.ExcludedDates} {
		for _, d := range dates {
			if err := d.Validate(); err != nil {
				return event, err
			}
			if _, err := d.Time(false); err != nil {
				return event, err
			}
		}
	}
	for _, r := range append(slices.Clone(event.InclusionRules), event.ExclusionRules...) {
		if err := validateAnchor(event.At, &r); err != nil {
			return event, err
		}
	}
	seen := map[int64]bool{}
	for i, exception := range event.Exceptions {
		if exception.OriginalStart < -maxDateMilliseconds || exception.OriginalStart > maxDateMilliseconds {
			return event, fmt.Errorf("exception originalStart exceeds representable timestamp range")
		}
		if seen[exception.OriginalStart] {
			return event, fmt.Errorf("duplicate occurrence exception")
		}
		seen[exception.OriginalStart] = true
		if exception.Replacement != nil {
			replacement := *exception.Replacement
			if replacement.Recurrence != nil || len(replacement.Exceptions)+len(replacement.AdditionalDates)+len(replacement.ExcludedDates)+len(replacement.ExclusionRules)+len(replacement.InclusionRules) > 0 {
				return event, fmt.Errorf("an occurrence replacement cannot itself repeat")
			}
			replacement, err = NormalizeEvent(replacement)
			if err != nil {
				return event, err
			}
			if !replacement.At.complete() {
				return event, fmt.Errorf("an occurrence replacement requires a complete date")
			}
			event.Exceptions[i].Replacement = &replacement
		}
	}
	return event, nil
}
func occurrence(event Event, series Date, at time.Time) (Occurrence, error) {
	p, err := duration(event.Duration)
	if err != nil {
		return Occurrence{}, err
	}
	if event.AllDay && p.String() == "PT0S" {
		p.days = 1
	}
	end, err := p.end(at)
	if err != nil {
		return Occurrence{}, err
	}
	return Occurrence{Kind: event.Kind, ItemID: event.ID, Title: event.Title, Description: event.Description, AllDay: event.AllDay,
		Metadata: event.Metadata, At: dateFrom(at, event.At), SeriesAt: series, Duration: event.Duration, Recurrence: event.Recurrence,
		EndAt: dateFrom(end, event.At), Recurring: event.Recurrence != nil || len(event.InclusionRules)+len(event.AdditionalDates) > 0, Start: at.UnixMilli(), End: end.UnixMilli(), OriginalStart: at.UnixMilli()}, nil
}

type Query struct {
	AnchorOnly bool     `json:"anchorOnly,omitempty"`
	Warnings   []string `json:"-"`
	Descending bool     `json:"descending,omitempty"`
	StartsOnly bool     `json:"startsOnly,omitempty"`
	Events     []Event  `json:"events"`
	From       int64    `json:"fromMs"`
	To         int64    `json:"toMs"`
	Limit      int      `json:"limit"`
	Cursor     *Cursor  `json:"cursor,omitempty"`
	MaxBytes   int      `json:"-"`
}

// A damaged stored event must not hide its healthy neighbors. Writes still use
// strict Event decoding; queries report each rejected record explicitly.
func (q *Query) UnmarshalJSON(data []byte) error {
	type plain Query
	var decoded plain
	envelope := struct {
		*plain
		Events []json.RawMessage `json:"events"`
	}{plain: &decoded}
	if err := Decode(data, &envelope); err != nil {
		return err
	}
	for index, raw := range envelope.Events {
		var event Event
		if err := Decode(raw, &event); err != nil {
			decoded.Warnings = append(decoded.Warnings, fmt.Sprintf("event at index %d: %v", index, err))
			continue
		}
		decoded.Events = append(decoded.Events, event)
	}
	*q = Query(decoded)
	return nil
}

type candidate struct {
	row  Occurrence
	next func() (Occurrence, bool, error)
}

func key(row Occurrence) Cursor {
	return Cursor{Kind: row.Kind, Start: row.Start, ItemID: row.ItemID, OriginalStart: row.OriginalStart}
}
func compareKeys(a, b Cursor) int {
	if a.Start < b.Start {
		return -1
	}
	if a.Start > b.Start {
		return 1
	}
	ak, bk := a.Kind, b.Kind
	if ak == "" {
		ak = "event"
	}
	if bk == "" {
		bk = "event"
	}
	if c := strings.Compare(ak, bk); c != 0 {
		return c
	}
	if a.ItemID < b.ItemID {
		return -1
	}
	if a.ItemID > b.ItemID {
		return 1
	}
	if a.OriginalStart < b.OriginalStart {
		return -1
	}
	if a.OriginalStart > b.OriginalStart {
		return 1
	}
	return 0
}

type candidates struct {
	rows       []candidate
	descending bool
}

func (q candidates) Len() int { return len(q.rows) }
func (q candidates) Less(i, j int) bool {
	c := compareKeys(key(q.rows[i].row), key(q.rows[j].row))
	if q.descending {
		return c > 0
	}
	return c < 0
}
func (q candidates) Swap(i, j int)   { q.rows[i], q.rows[j] = q.rows[j], q.rows[i] }
func (q *candidates) Push(value any) { q.rows = append(q.rows, value.(candidate)) }
func (q *candidates) Pop() any {
	old := q.rows
	n := len(old)
	v := old[n-1]
	q.rows = old[:n-1]
	return v
}

// Occurrences merges one lazy iterator per event. Space is O(events + page),
// rather than O(events * page). Cursor order is stable (instant, item ID).
func Occurrences(ctx context.Context, query Query) (Page, error) {
	page := Page{Occurrences: []Occurrence{}, Warnings: slices.Clone(query.Warnings)}
	if query.From < -maxDateMilliseconds || query.To > maxDateMilliseconds {
		return page, fmt.Errorf("query exceeds representable timestamp range")
	}
	if query.To < query.From {
		return page, fmt.Errorf("to must be greater than or equal to from")
	}
	if query.Limit < 1 {
		return page, fmt.Errorf("page limit must be a positive integer")
	}
	queue := &candidates{descending: query.Descending}
	bytes := 0
	for _, event := range query.Events {
		if err := ctx.Err(); err != nil {
			return page, err
		}
		event, err := NormalizeEvent(event)
		if err != nil {
			page.Warnings = append(page.Warnings, fmt.Sprintf("event %d: %v", event.ID, err))
			continue
		}
		if !event.At.complete() && (query.AnchorOnly || (event.Recurrence == nil && len(event.InclusionRules) == 0)) {
			page.Warnings = append(page.Warnings, fmt.Sprintf("event %d has an incomplete date; a complete date or yearly month/day recurrence is required to project its anchor", event.ID))
		}
		next, err := eventIterator(ctx, event, query)
		if err != nil {
			if ctx.Err() != nil {
				return page, ctx.Err()
			}
			page.Warnings = append(page.Warnings, fmt.Sprintf("event %d: %v", event.ID, err))
			continue
		}
		row, ok, err := next()
		if err != nil {
			return page, err
		}
		if ok {
			heap.Push(queue, candidate{row, next})
		}
	}
	if len(page.Warnings) > 0 {
		encoded, _ := json.Marshal(page.Warnings)
		bytes += len(encoded) + len(`,"warnings":`)
	}
	for queue.Len() > 0 {
		if err := ctx.Err(); err != nil {
			return page, err
		}
		item := heap.Pop(queue).(candidate)
		rowBytes, err := json.Marshal(item.row)
		if err != nil {
			return page, err
		}
		continuation, _ := json.Marshal(key(item.row))
		prospective := bytes + len(rowBytes) + len(page.Occurrences) + len(continuation) + len(`{"occurrences":[],"nextCursor":}`)
		if query.MaxBytes > 0 && prospective > query.MaxBytes && len(page.Occurrences) == 0 {
			return page, fmt.Errorf("one occurrence exceeds configured response byte safeguard")
		}
		if len(page.Occurrences) == query.Limit || (query.MaxBytes > 0 && prospective > query.MaxBytes) {
			last := page.Occurrences[len(page.Occurrences)-1]
			after := key(last)
			page.Next = &after
			break
		}
		page.Occurrences = append(page.Occurrences, item.row)
		bytes += len(rowBytes)
		row, ok, err := item.next()
		if err != nil {
			return page, err
		}
		if ok {
			heap.Push(queue, candidate{row, item.next})
		}
	}
	return page, nil
}
func eventIterator(ctx context.Context, event Event, query Query) (func() (Occurrence, bool, error), error) {
	if query.AnchorOnly {
		used := false
		return func() (Occurrence, bool, error) {
			if used || !event.At.complete() {
				return Occurrence{}, false, nil
			}
			used = true
			t, err := event.At.Time(false)
			if err != nil {
				return Occurrence{}, false, err
			}
			row, err := occurrence(event, event.At, t)
			if query.Cursor != nil && compareKeys(key(row), *query.Cursor) <= 0 {
				return row, false, err
			}
			return row, true, err
		}, nil
	}
	from, to := time.UnixMilli(query.From).UTC(), time.UnixMilli(query.To).UTC()
	p, _ := duration(event.Duration)
	if event.AllDay && p.String() == "PT0S" {
		p.days = 1
	}
	startSearch := from
	if p.String() != "PT0S" && !query.StartsOnly {
		startSearch = p.searchStart(from)
	}
	if !query.Descending && query.Cursor != nil && query.Cursor.Start > startSearch.UnixMilli() {
		startSearch = time.UnixMilli(query.Cursor.Start).UTC()
	}
	suppressed := map[int64]bool{}
	for _, d := range event.ExcludedDates {
		t, _ := d.Time(false)
		suppressed[t.UnixMilli()] = true
	}
	fixed := []Occurrence{}
	for _, ex := range event.Exceptions {
		suppressed[ex.OriginalStart] = true
		if ex.Replacement != nil {
			replacement := *ex.Replacement
			replacement.ID = event.ID
			t, _ := replacement.At.Time(false)
			row, err := occurrence(replacement, event.At, t)
			if err != nil {
				return nil, err
			}
			row.Recurring = true
			row.OriginalStart = ex.OriginalStart
			row.IsException = true
			fixed = append(fixed, row)
		}
	}
	for _, d := range event.AdditionalDates {
		t, _ := d.Time(false)
		row, err := occurrence(event, event.At, t)
		if err != nil {
			return nil, err
		}
		row.Recurring = true
		fixed = append(fixed, row)
	}
	if event.Recurrence == nil && len(event.InclusionRules) == 0 && event.At.complete() {
		t, _ := event.At.Time(false)
		row, err := occurrence(event, event.At, t)
		if err != nil {
			return nil, err
		}
		fixed = append(fixed, row)
	}
	slices.SortFunc(fixed, func(a, b Occurrence) int {
		c := compareKeys(key(a), key(b))
		if query.Descending {
			return -c
		}
		return c
	})
	exclusions := []nextTime{}
	exDates := []*time.Time{}
	for _, r := range event.ExclusionRules {
		next, err := queryIterator(ctx, event.At, r, startSearch, to, query)
		if err != nil {
			return nil, err
		}
		t, ok, err := next()
		if err != nil {
			return nil, err
		}
		var pendingExclusion *time.Time
		if ok {
			pendingExclusion = &t
		}
		exclusions = append(exclusions, next)
		exDates = append(exDates, pendingExclusion)
	}
	var recurring nextTime
	var pending *time.Time
	rules := slices.Clone(event.InclusionRules)
	if event.Recurrence != nil {
		rules = append(rules, *event.Recurrence)
	}
	if len(rules) > 0 {
		var err error
		recurring, err = inclusionIterator(ctx, event.At, rules, startSearch, to, query)
		if err != nil {
			return nil, err
		}
		t, ok, err := recurring()
		if err != nil {
			return nil, err
		}
		if ok {
			pending = &t
		}
	}
	index := 0
	var last *Cursor
	return func() (Occurrence, bool, error) {
		for {
			if err := ctx.Err(); err != nil {
				return Occurrence{}, false, err
			}
			var row Occurrence
			replacement := false
			fixedFirst := index < len(fixed) && pending == nil
			if index < len(fixed) && pending != nil {
				c := compareKeys(key(fixed[index]), Cursor{Kind: event.Kind, Start: pending.UnixMilli(), ItemID: event.ID, OriginalStart: pending.UnixMilli()})
				fixedFirst = (!query.Descending && c <= 0) || (query.Descending && c >= 0)
			}
			if fixedFirst {
				row = fixed[index]
				index++
				replacement = row.IsException
			} else if pending != nil {
				var err error
				row, err = occurrence(event, event.At, *pending)
				if err != nil {
					return row, false, err
				}
				t, ok, err := recurring()
				if err != nil {
					return row, false, err
				}
				pending = nil
				if ok && ((!query.Descending && !t.After(to)) || (query.Descending && !t.Before(startSearch))) {
					pending = &t
				}
			} else {
				return Occurrence{}, false, nil
			}
			if row.Start > query.To {
				if query.Descending {
					continue
				}
				return Occurrence{}, false, nil
			}
			if row.Start < query.From && (query.StartsOnly || event.Kind == "todo" || row.End <= query.From || row.End == row.Start) {
				continue
			}
			if query.Cursor != nil {
				c := compareKeys(key(row), *query.Cursor)
				if (!query.Descending && c <= 0) || (query.Descending && c >= 0) {
					continue
				}
			}
			if last != nil && last.Start == row.Start && last.OriginalStart == row.OriginalStart {
				continue
			}
			if !replacement {
				if suppressed[row.Start] {
					continue
				}
				excluded := false
				for i, next := range exclusions {
					for exDates[i] != nil && ((!query.Descending && exDates[i].UnixMilli() < row.Start) || (query.Descending && exDates[i].UnixMilli() > row.Start)) {
						t, ok, err := next()
						if err != nil {
							return row, false, err
						}
						exDates[i] = nil
						if ok {
							exDates[i] = &t
						}
					}
					if exDates[i] != nil && exDates[i].UnixMilli() == row.Start {
						excluded = true
					}
				}
				if excluded {
					continue
				}
			}
			after := key(row)
			last = &after
			return row, true, nil
		}
	}, nil
}

// Merge inclusion rules lazily. The event iterator removes duplicate instants
// and applies the same exclusions and exceptions to the whole union.
func inclusionIterator(ctx context.Context, at Date, rules []Rule, from, to time.Time, q Query) (nextTime, error) {
	nexts := make([]nextTime, len(rules))
	pending := make([]*time.Time, len(rules))
	for i, rule := range rules {
		next, err := queryIterator(ctx, at, rule, from, to, q)
		if err != nil {
			return nil, err
		}
		nexts[i] = next
		t, ok, err := next()
		if err != nil {
			return nil, err
		}
		if ok {
			pending[i] = &t
		}
	}
	return func() (time.Time, bool, error) {
		index := -1
		for i, t := range pending {
			if t != nil && (index == -1 || (!q.Descending && t.Before(*pending[index])) || (q.Descending && t.After(*pending[index]))) {
				index = i
			}
		}
		if index == -1 {
			return time.Time{}, false, nil
		}
		result := *pending[index]
		t, ok, err := nexts[index]()
		pending[index] = nil
		if ok {
			pending[index] = &t
		}
		return result, true, err
	}, nil
}

// Adjacent finds previous and next without inventing a date-window policy.
func Adjacent(ctx context.Context, at Date, rule Rule, instant int64, inclusive bool, direction string) (*Occurrence, error) {
	if err := validateAnchor(at, &rule); err != nil {
		return nil, err
	}
	if !at.complete() {
		return nil, fmt.Errorf("adjacent recurrence requires a complete anchor date")
	}
	from := time.UnixMilli(instant).UTC()
	search := from
	if direction == "previous" {
		loc, _ := at.location()
		ceiling, err := resolveWall(time.Date(9999, 12, 31, 23, 59, 59, 999000000, time.UTC), loc, true)
		if err != nil {
			return nil, err
		}
		if from.After(ceiling) {
			from = ceiling
			inclusive = true
		}
		// Seek progressively backwards in recurrence periods, not a fixed horizon.
		days := 1
		for {
			interval := rInterval(rule)
			switch rule.Frequency {
			case "yearly":
				if interval > (from.Year()-anchorYear(at)+1)/days {
					search, _ = at.Time(false)
				} else {
					search = from.AddDate(-interval*days, 0, 0)
				}
			case "monthly":
				if interval > ((from.Year()-anchorYear(at)+1)*12)/days {
					search, _ = at.Time(false)
				} else {
					search = from.AddDate(0, -interval*days, 0)
				}
			default:
				units := map[string]int64{"weekly": 604800, "daily": 86400, "hourly": 3600, "minutely": 60, "secondly": 1}
				anchor, _ := at.Time(false)
				span := (from.Unix()-anchor.Unix())/units[rule.Frequency] + 2
				if int64(interval) > span/int64(days) {
					search = anchor
				} else {
					search = time.Unix(from.Unix()-int64(interval)*int64(days)*units[rule.Frequency], int64(from.Nanosecond()))
				}
			}
			anchor, _ := at.Time(false)
			if search.Before(anchor) {
				search = anchor
			}
			next, err := ruleIterator(ctx, at, rule, search)
			if err != nil {
				return nil, err
			}
			var found *Occurrence
			for {
				t, ok, err := next()
				if err != nil {
					return nil, err
				}
				if !ok || t.After(from) || (!inclusive && t.Equal(from)) {
					break
				}
				row, _ := occurrence(Event{At: at, Duration: "PT0S", Recurrence: &rule}, at, t)
				found = &row
			}
			if found != nil || !search.After(anchor) {
				return found, nil
			}
			days *= 2
		}
	}
	if direction != "next" {
		return nil, fmt.Errorf("direction must be previous or next")
	}
	next, err := ruleIterator(ctx, at, rule, search)
	if err != nil {
		return nil, err
	}
	for {
		t, ok, err := next()
		if err != nil {
			return nil, err
		}
		if !ok {
			return nil, nil
		}
		if !inclusive && t.Equal(from) {
			continue
		}
		row, err := occurrence(Event{At: at, Duration: "PT0S", Recurrence: &rule}, at, t)
		return &row, err
	}
}

func rInterval(rule Rule) int {
	if rule.Interval == 0 {
		return 1
	}
	return rule.Interval
}
func anchorYear(at Date) int { return val(at.Year, 1) }
func queryIterator(ctx context.Context, at Date, rule Rule, from, to time.Time, q Query) (nextTime, error) {
	if !q.Descending {
		return ruleIterator(ctx, at, rule, from)
	}
	anchor, err := concreteAnchor(at, from)
	if err != nil {
		return nil, err
	}
	at = anchor
	cursor := to.UnixMilli()
	if q.Cursor != nil && q.Cursor.Start < cursor {
		cursor = q.Cursor.Start
	}
	inclusive := true
	loc, _ := at.location()
	return func() (time.Time, bool, error) {
		row, err := Adjacent(ctx, at, rule, cursor, inclusive, "previous")
		if err != nil {
			return time.Time{}, false, err
		}
		if row == nil || row.Start < from.UnixMilli() {
			return time.Time{}, false, nil
		}
		cursor = row.Start
		inclusive = false
		return time.UnixMilli(row.Start).In(loc), true, nil
	}, nil
}
