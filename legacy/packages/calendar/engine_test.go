package calendar

import (
	"context"
	"encoding/json"
	"fmt"
	"sync"
	"testing"
	"time"
)

func date(value string) Date {
	t, err := time.Parse("2006-01-02T15:04:05", value)
	if err != nil {
		panic(err)
	}
	return Date{Year: ptr(t.Year()), Month: ptr(int(t.Month())), Day: ptr(t.Day()), Hour: ptr(t.Hour()), Minute: ptr(t.Minute()), Second: ptr(t.Second())}
}
func event(at string, r *Rule) Event {
	return Event{ID: 1, Title: "Test", At: date(at), Duration: "PT0S", Recurrence: r}
}
func ms(value string) int64 {
	t, err := time.Parse(time.RFC3339, value)
	if err != nil {
		panic(err)
	}
	return t.UnixMilli()
}
func TestRuleCapabilities(t *testing.T) {
	tests := []struct {
		name string
		rule Rule
		want string
	}{
		{"yearly", Rule{Frequency: "yearly"}, "2027-01-01T09:00:00Z"},
		{"monthly", Rule{Frequency: "monthly"}, "2026-02-01T09:00:00Z"},
		{"weekly", Rule{Frequency: "weekly", Interval: 2}, "2026-01-15T09:00:00Z"},
		{"daily", Rule{Frequency: "daily"}, "2026-01-02T09:00:00Z"},
		{"hourly", Rule{Frequency: "hourly"}, "2026-01-01T10:00:00Z"},
		{"minutely", Rule{Frequency: "minutely"}, "2026-01-01T09:01:00Z"},
		{"secondly", Rule{Frequency: "secondly"}, "2026-01-01T09:00:01Z"},
		{"weekdays", Rule{Frequency: "weekly", ByDay: []Weekday{{Type: "NDay", Day: "mo"}, {Type: "NDay", Day: "we"}}}, "2026-01-05T09:00:00Z"},
		{"last Friday", Rule{Frequency: "monthly", ByDay: []Weekday{{Type: "NDay", Day: "fr", Nth: ptr(-1)}}}, "2026-01-30T09:00:00Z"},
		{"second Wednesday", Rule{Frequency: "monthly", ByDay: []Weekday{{Type: "NDay", Day: "we", Nth: ptr(2)}}}, "2026-01-14T09:00:00Z"},
		{"month", Rule{Frequency: "yearly", ByMonth: []string{"5"}}, "2026-05-01T09:00:00Z"},
		{"last month day", Rule{Frequency: "monthly", ByMonthDay: []int{-1}}, "2026-01-31T09:00:00Z"},
		{"year day", Rule{Frequency: "yearly", ByYearDay: []int{100}}, "2026-04-10T09:00:00Z"},
		{"week number", Rule{Frequency: "yearly", ByWeekNo: []int{2}, ByDay: []Weekday{{Type: "NDay", Day: "mo"}}}, "2026-01-05T09:00:00Z"},
		{"hour", Rule{Frequency: "daily", ByHour: []int{17}}, "2026-01-01T17:00:00Z"},
		{"minute", Rule{Frequency: "hourly", ByMinute: []int{30}}, "2026-01-01T09:30:00Z"},
		{"second", Rule{Frequency: "minutely", BySecond: []int{45}}, "2026-01-01T09:00:45Z"},
		{"position", Rule{Frequency: "monthly", ByDay: []Weekday{{Type: "NDay", Day: "mo"}, {Type: "NDay", Day: "fr"}}, BySetPosition: []int{-1}}, "2026-01-30T09:00:00Z"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			tt.rule.Type = "RecurrenceRule"
			result, err := Adjacent(context.Background(), date("2026-01-01T09:00:00"), tt.rule, ms("2026-01-01T09:00:00Z"), false, "next")
			if err != nil || result == nil {
				t.Fatalf("result %v: %v", result, err)
			}
			if result.Start != ms(tt.want) {
				t.Fatalf("got %s want %s", time.UnixMilli(result.Start), tt.want)
			}
		})
	}
}
func TestDateDSTAndDuration(t *testing.T) {
	at := date("2026-03-28T03:30:00")
	at.Zone = "Europe/Athens"
	rule := Rule{Type: "RecurrenceRule", Frequency: "daily", Count: 3}
	start, _ := at.Time(false)
	next, err := Adjacent(context.Background(), at, rule, start.UnixMilli(), false, "next")
	if err != nil || next == nil || next.Start != ms("2026-03-30T00:30:00Z") {
		t.Fatalf("skip DST gap: %v %v", next, err)
	}
	nonexistent := date("2026-03-29T03:30:00")
	nonexistent.Zone = at.Zone
	shifted, err := nonexistent.Time(false)
	if err != nil || shifted.Hour() != 4 || shifted.Minute() != 30 {
		t.Fatalf("gap should shift forward: %v %v", shifted, err)
	}
	ambiguous := date("2026-10-25T03:30:00")
	ambiguous.Zone = at.Zone
	resolved, err := ambiguous.Time(false)
	if err != nil || resolved.UnixMilli() != ms("2026-10-25T00:30:00Z") {
		t.Fatalf("ambiguous: %s %v", resolved, err)
	}
	day := date("2026-03-28T12:00:00")
	day.Zone = at.Zone
	s, _ := day.Time(false)
	p, _ := duration("P1D")
	end, _ := p.end(s)
	if end.Sub(s) != 23*time.Hour {
		t.Fatalf("calendar day elapsed %s", end.Sub(s))
	}
	p, _ = duration("PT24H")
	end, _ = p.end(s)
	if end.Sub(s) != 24*time.Hour {
		t.Fatalf("elapsed day: %s", end.Sub(s))
	}
}
func TestYearlessBirthdayAndLeapDay(t *testing.T) {
	rule := Rule{Type: "RecurrenceRule", Frequency: "yearly"}
	e := Event{ID: 1, Title: "Birthday", At: Date{Month: ptr(2), Day: ptr(29)}, AllDay: true, Recurrence: &rule}
	page, err := Occurrences(context.Background(), Query{Events: []Event{e}, From: ms("2025-01-01T00:00:00Z"), To: ms("2033-01-01T00:00:00Z"), Limit: 10})
	if err != nil || len(page.Occurrences) != 2 {
		t.Fatalf("%v %v", page, err)
	}
	if *page.Occurrences[0].At.Year != 2028 || *page.Occurrences[1].At.Year != 2032 {
		t.Fatal(page)
	}
	if page.Occurrences[0].End-page.Occurrences[0].Start != 86400000 {
		t.Fatal("all-day zero duration must cover a day")
	}
}
func TestExceptionsAndOverlap(t *testing.T) {
	r := Rule{Type: "RecurrenceRule", Frequency: "daily", Count: 5}
	e := event("2026-01-01T09:00:00", &r)
	e.Duration = "P2D"
	moved := event("2026-01-08T10:00:00", nil)
	e.Exceptions = []Exception{{OriginalStart: ms("2026-01-02T09:00:00Z")}, {OriginalStart: ms("2026-01-03T09:00:00Z"), Replacement: &moved}}
	e.ExcludedDates = []Date{date("2026-01-04T09:00:00")}
	e.AdditionalDates = []Date{date("2026-01-10T09:00:00")}
	page, err := Occurrences(context.Background(), Query{Events: []Event{e}, From: ms("2026-01-02T00:00:00Z"), To: ms("2026-01-12T00:00:00Z"), Limit: 20})
	if err != nil {
		t.Fatal(err)
	}
	want := []int{1, 5, 8, 10}
	if len(page.Occurrences) != len(want) {
		t.Fatalf("got %+v", page)
	}
	for i, row := range page.Occurrences {
		if *row.At.Day != want[i] {
			t.Fatal(page)
		}
	}
}
func TestEndingConditionsAndHorizon(t *testing.T) {
	r := Rule{Type: "RecurrenceRule", Frequency: "daily", Count: 2}
	result, err := Adjacent(context.Background(), date("2026-01-01T09:00:00"), r, ms("2026-01-02T09:00:00Z"), false, "next")
	if err != nil || result != nil {
		t.Fatalf("count: %v %v", result, err)
	}
	r.Count = 0
	r.Until = "2026-01-02T09:00"
	result, err = Adjacent(context.Background(), date("2026-01-01T09:00:00"), r, ms("2026-01-02T09:00:00Z"), true, "next")
	if err != nil || result == nil {
		t.Fatalf("inclusive until: %v %v", result, err)
	}
	r.Until = ""
	r.Frequency = "yearly"
	result, err = Adjacent(context.Background(), date("1600-01-01T09:00:00"), r, ms("2500-01-01T09:00:00Z"), false, "next")
	if err != nil || result == nil || *result.At.Year != 2501 {
		t.Fatalf("no 290-year horizon: %v %v", result, err)
	}
}
func TestDensePagingAndCancellation(t *testing.T) {
	r := Rule{Type: "RecurrenceRule", Frequency: "secondly"}
	events := []Event{}
	for i := 1; i <= 40; i++ {
		e := event("2020-01-01T00:00:00", &r)
		e.ID = int64(i)
		events = append(events, e)
	}
	q := Query{Events: events, From: ms("2026-01-01T00:00:00Z"), To: ms("2026-01-02T00:00:00Z"), Limit: 43}
	one, err := Occurrences(context.Background(), q)
	if err != nil {
		t.Fatal(err)
	}
	if len(one.Occurrences) != 43 || one.Next == nil {
		t.Fatal(one)
	}
	q.Cursor = one.Next
	two, err := Occurrences(context.Background(), q)
	if err != nil || len(two.Occurrences) != 43 {
		t.Fatalf("%v %v", two, err)
	}
	if two.Occurrences[0].ItemID != 4 || two.Occurrences[0].Start != ms("2026-01-01T00:00:01Z") {
		t.Fatal(two.Occurrences[0])
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := Occurrences(ctx, q); err != context.Canceled {
		t.Fatalf("cancellation: %v", err)
	}
}
func TestValidation(t *testing.T) {
	for _, bad := range []string{
		`{"@type":"RecurrenceRule","frequency":"daily","byMonthDay":[0]}`,
	} {
		var r Rule
		if err := json.Unmarshal([]byte(bad), &r); err == nil {
			t.Errorf("accepted %s", bad)
		}
	}
	for _, year := range []int{1, 99, 100, 2000, 9999} {
		d := Date{Year: ptr(year), Month: ptr(1), Day: ptr(1)}
		if err := d.Validate(); err != nil {
			t.Fatal(fmt.Sprintf("year %d: %v", year, err))
		}
	}
}

func TestByteBoundedPagesAndMovedIdentities(t *testing.T) {
	r := Rule{Type: "RecurrenceRule", Frequency: "secondly"}
	e := event("2026-01-01T00:00:00", &r)
	q := Query{Events: []Event{e}, From: ms("2026-01-01T00:00:00Z"), To: ms("2026-01-02T00:00:00Z"), Limit: 1_000_000, MaxBytes: 4096}
	page, err := Occurrences(context.Background(), q)
	if err != nil {
		t.Fatal(err)
	}
	data, _ := json.Marshal(page)
	if len(data) > q.MaxBytes || len(page.Occurrences) == 0 || page.Next == nil {
		t.Fatalf("page length=%d rows=%d cursor=%v", len(data), len(page.Occurrences), page.Next)
	}
	// Multiple originals moved to one instant must remain separately editable
	// and pageable, even when the exception array is in the opposite order.
	r.Frequency = "daily"
	r.Count = 3
	moved := event("2026-01-04T09:00:00", nil)
	e = event("2026-01-01T09:00:00", &r)
	e.Exceptions = []Exception{
		{OriginalStart: ms("2026-01-03T09:00:00Z"), Replacement: &moved},
		{OriginalStart: ms("2026-01-02T09:00:00Z"), Replacement: &moved},
	}
	q = Query{Events: []Event{e}, From: ms("2026-01-04T00:00:00Z"), To: ms("2026-01-04T23:59:59Z"), Limit: 1}
	page, err = Occurrences(context.Background(), q)
	if err != nil || len(page.Occurrences) != 1 || page.Next == nil {
		t.Fatalf("%+v %v", page, err)
	}
	q.Cursor = page.Next
	second, err := Occurrences(context.Background(), q)
	if err != nil || len(second.Occurrences) != 1 || second.Occurrences[0].OriginalStart <= page.Occurrences[0].OriginalStart {
		t.Fatalf("%+v %v", second, err)
	}
}

func TestYearOneRecurrenceAndCalendarPreview(t *testing.T) {
	e := event("0001-01-01T00:00:00", &Rule{Type: "RecurrenceRule", Frequency: "daily", Count: 2})
	start, _ := e.At.Time(false)
	page, err := Occurrences(context.Background(), Query{Events: []Event{e}, From: start.UnixMilli(), To: start.AddDate(0, 0, 2).UnixMilli(), Limit: 10})
	if err != nil || len(page.Occurrences) != 2 {
		t.Fatalf("%+v %v", page, err)
	}
	from := date("2026-03-28T12:00:00")
	from.Zone = "Europe/Athens"
	to := date("2026-03-29T12:00:00")
	to.Zone = from.Zone
	result, err := Execute(context.Background(), Request{Operation: "durationBetween", From: &from, To: &to})
	if err != nil || result.(Object)["duration"] != "PT23H" {
		t.Fatalf("%v %v", result, err)
	}
	result, err = Execute(context.Background(), Request{Operation: "durationBetween", From: &from, To: &to, AllDay: true})
	if err != nil || result.(Object)["duration"] != "P2D" {
		t.Fatalf("%v %v", result, err)
	}
}

func TestValidCountAcrossDSTAndLeapSecondSelector(t *testing.T) {
	at := date("2026-03-28T03:30:00")
	at.Zone = "Europe/Athens"
	r := Rule{Type: "RecurrenceRule", Frequency: "daily", Count: 3}
	e := Event{ID: 1, Title: "Gap count", At: at, Recurrence: &r}
	page, err := Occurrences(context.Background(), Query{Events: []Event{e}, From: ms("2026-03-27T00:00:00Z"), To: ms("2026-04-02T00:00:00Z"), Limit: 10})
	if err != nil || len(page.Occurrences) != 3 {
		t.Fatalf("%+v %v", page, err)
	}
	for i, want := range []int{28, 30, 31} {
		if *page.Occurrences[i].At.Day != want {
			t.Fatal(page)
		}
	}
	r = Rule{Type: "RecurrenceRule", Frequency: "minutely", BySecond: []int{59, 60}, Count: 2}
	e = event("2026-01-01T00:00:00", &r)
	page, err = Occurrences(context.Background(), Query{Events: []Event{e}, From: ms("2026-01-01T00:00:00Z"), To: ms("2026-01-01T00:03:00Z"), Limit: 10})
	if err != nil || len(page.Occurrences) != 2 || *page.Occurrences[0].At.Second != 59 || *page.Occurrences[1].At.Minute != 1 {
		t.Fatalf("%+v %v", page, err)
	}
}
func TestConcurrentQueriesDoNotMutateEvents(t *testing.T) {
	r := Rule{Type: "RecurrenceRule", Frequency: "daily", Count: 3}
	e := event("2026-01-01T09:00:00", &r)
	moved := event("2026-01-05T10:00:00", nil)
	e.Exceptions = []Exception{{OriginalStart: ms("2026-01-02T09:00:00Z"), Replacement: &moved}}
	q := Query{Events: []Event{e}, From: ms("2026-01-01T00:00:00Z"), To: ms("2026-01-07T00:00:00Z"), Limit: 10}
	before, _ := json.Marshal(q.Events)
	var work sync.WaitGroup
	for i := 0; i < 12; i++ {
		work.Add(1)
		go func() {
			defer work.Done()
			if _, err := Occurrences(context.Background(), q); err != nil {
				t.Error(err)
			}
		}()
	}
	work.Wait()
	after, _ := json.Marshal(q.Events)
	if string(before) != string(after) {
		t.Fatal("query mutated source records")
	}
}

func TestLongDurationsAndTimestampSafeguard(t *testing.T) {
	e := event("1600-01-01T00:00:00", &Rule{Type: "RecurrenceRule", Frequency: "yearly", Count: 3})
	e.Duration = "P1000Y"
	page, err := Occurrences(context.Background(), Query{Events: []Event{e}, From: ms("2500-06-01T00:00:00Z"), To: ms("2500-06-02T00:00:00Z"), Limit: 10})
	if err != nil || len(page.Occurrences) != 3 {
		t.Fatalf("long overlapping series: %+v %v", page, err)
	}
	e = event("2026-01-01T00:00:00", nil)
	e.Duration = "PT10000000000S"
	normalized, err := NormalizeEvent(e)
	if err != nil {
		t.Fatal(err)
	}
	start, _ := normalized.At.Time(false)
	row, err := occurrence(normalized, normalized.At, start)
	if err != nil || row.End-row.Start != 10_000_000_000_000 {
		t.Fatalf("elapsed duration: %+v %v", row, err)
	}
	e = event("9999-12-31T00:00:00", nil)
	e.AllDay = true
	normalized, err = NormalizeEvent(e)
	if err != nil {
		t.Fatal(err)
	}
	start, _ = normalized.At.Time(false)
	row, err = occurrence(normalized, normalized.At, start)
	if err != nil || *row.EndAt.Year != 10000 {
		t.Fatalf("exclusive final day end: %+v %v", row, err)
	}
	for _, value := range []string{"P999999999999999999Y", "PT999999999999999999S", "P200000000D"} {
		e.Duration = value
		if _, err := NormalizeEvent(e); err == nil {
			t.Fatalf("accepted unrepresentable duration %s", value)
		}
	}
}

func TestReversePagingMatchesForward(t *testing.T) {
	daily := event("2026-03-28T03:30:00", &Rule{Type: "RecurrenceRule", Frequency: "daily", Count: 5})
	daily.At.Zone = "Europe/Athens"
	daily.Duration = "P2D"
	daily.ExcludedDates = []Date{date("2026-03-31T00:30:00")}
	moved := event("2026-04-02T09:00:00", nil)
	daily.Exceptions = []Exception{
		{OriginalStart: ms("2026-03-30T00:30:00Z"), Replacement: &moved},
		{OriginalStart: ms("2026-04-01T00:30:00Z"), Replacement: &moved},
	}
	daily.AdditionalDates = []Date{date("2026-04-03T09:00:00")}
	filtered := event("2026-01-01T09:00:00", &Rule{Type: "RecurrenceRule", Frequency: "monthly", ByDay: []Weekday{{Type: "NDay", Day: "mo"}, {Type: "NDay", Day: "fr"}}, BySetPosition: []int{-1}, Until: "2026-04-30T23:59:59"})
	filtered.ID = 2
	filtered.ExclusionRules = []Rule{{Type: "RecurrenceRule", Frequency: "yearly", ByMonth: []string{"2"}, ByMonthDay: []int{27}}}
	birthday := Event{ID: 3, Title: "Leap birthday", At: Date{Month: ptr(2), Day: ptr(29)}, AllDay: true, Recurrence: &Rule{Type: "RecurrenceRule", Frequency: "yearly"}}
	for name, query := range map[string]Query{
		"mixed":    {Events: []Event{daily, filtered}, From: ms("2026-03-28T00:00:00Z"), To: ms("2026-04-30T23:59:59Z"), Limit: 100},
		"yearless": {Events: []Event{birthday}, From: ms("2025-01-01T00:00:00Z"), To: ms("2033-01-01T00:00:00Z"), Limit: 100},
	} {
		t.Run(name, func(t *testing.T) {
			forward, err := Occurrences(context.Background(), query)
			if err != nil || len(forward.Warnings) > 0 || len(forward.Occurrences) == 0 {
				t.Fatalf("%+v %v", forward, err)
			}
			query.Descending = true
			query.Limit = 1
			var reverse []Occurrence
			for {
				page, err := Occurrences(context.Background(), query)
				if err != nil {
					t.Fatal(err)
				}
				reverse = append(reverse, page.Occurrences...)
				if page.Next == nil {
					break
				}
				query.Cursor = page.Next
				if len(reverse) > len(forward.Occurrences) {
					t.Fatal("paging did not advance")
				}
			}
			if len(reverse) != len(forward.Occurrences) {
				t.Fatalf("forward %d reverse %d", len(forward.Occurrences), len(reverse))
			}
			for i, row := range reverse {
				want := forward.Occurrences[len(forward.Occurrences)-i-1]
				if compareKeys(key(row), key(want)) != 0 {
					t.Fatalf("reverse[%d]=%+v want %+v", i, row, want)
				}
			}
		})
	}
}

func TestQueryReportsInvalidNeighborsAndStrictExceptions(t *testing.T) {
	e := event("2026-01-01T00:00:00", nil)
	good, _ := json.Marshal(e)
	badDate := e
	badDate.ID = 2
	badDate.At.Month = ptr(13)
	invalid, _ := json.Marshal(badDate)
	raw := fmt.Sprintf(`{"operation":"query","query":{"events":[%s,%s,{"id":3,"recurrence":{"frequency":"nonsense"}}],"fromMs":%d,"toMs":%d}}`, good, invalid, ms("2026-01-01T00:00:00Z"), ms("2026-01-02T00:00:00Z"))
	reply, err := ResponseBytes(context.Background(), []byte(raw), Config{MaxResponseBytes: 10000, PageSize: 10})
	if err != nil {
		t.Fatal(err)
	}
	var page Page
	if err := json.Unmarshal(reply, &page); err != nil {
		t.Fatal(err)
	}
	if len(page.Occurrences) != 1 || page.Occurrences[0].ItemID != 1 || len(page.Warnings) != 2 {
		t.Fatalf("%s", reply)
	}
	for _, raw := range []string{`{}`, `{"originalStart":null}`, `{"originalStart":1.2}`} {
		var exception Exception
		if err := json.Unmarshal([]byte(raw), &exception); err == nil {
			t.Fatalf("accepted %s", raw)
		}
	}
	var epoch Exception
	if err := json.Unmarshal([]byte(`{"originalStart":0}`), &epoch); err != nil {
		t.Fatal(err)
	}
}

func TestIntervalsBeyondCalendarDoNotOverflow(t *testing.T) {
	for frequency := range frequencies {
		t.Run(frequency, func(t *testing.T) {
			e := event("2026-01-01T00:00:00", &Rule{Type: "RecurrenceRule", Frequency: frequency, Interval: int(^uint(0) >> 1), Count: 2})
			page, err := Occurrences(context.Background(), Query{Events: []Event{e}, From: ms("2026-01-01T00:00:00Z"), To: ms("9999-12-31T23:59:59Z"), Limit: 10})
			if err != nil || len(page.Warnings) > 0 || len(page.Occurrences) != 1 {
				t.Fatalf("%+v %v", page, err)
			}
		})
	}
}

func TestUnzonedDatesDoNotUseHostZone(t *testing.T) {
	original := time.Local
	defer func() { time.Local = original }()
	for _, offset := range []int{-8 * 3600, 2 * 3600, 13 * 3600} {
		time.Local = time.FixedZone("host", offset)
		at := date("2026-01-01T09:30:00")
		instant, err := at.Time(false)
		if err != nil || instant.UnixMilli() != ms("2026-01-01T09:30:00Z") {
			t.Fatalf("host offset %d: %v %v", offset, instant, err)
		}
	}
}

func TestCancellationDuringActiveExpansion(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	timer := time.AfterFunc(5*time.Millisecond, cancel)
	defer timer.Stop()
	_, err := Occurrences(ctx, Query{
		Events: []Event{event("2026-01-01T00:00:00", &Rule{Type: "RecurrenceRule", Frequency: "secondly"})},
		From:   ms("2026-01-01T00:00:00Z"), To: ms("2027-01-01T00:00:00Z"), Limit: 1_000_000,
	})
	if err != context.Canceled {
		t.Fatalf("active cancellation: %v", err)
	}
}

func TestAllDayDurationRetainsNonMidnightEnd(t *testing.T) {
	e := Event{ID: 1, Title: "Long day", At: Date{Year: ptr(2026), Month: ptr(1), Day: ptr(1)}, AllDay: true, Duration: "PT36H"}
	page, err := Occurrences(context.Background(), Query{Events: []Event{e}, From: ms("2026-01-01T00:00:00Z"), To: ms("2026-01-03T00:00:00Z"), Limit: 10})
	if err != nil || len(page.Occurrences) != 1 || val(page.Occurrences[0].EndAt.Hour, 0) != 12 || *page.Occurrences[0].EndAt.Day != 2 {
		t.Fatalf("%+v %v", page, err)
	}
}

func TestForgivingDatesAndConfiguredZone(t *testing.T) {
	for _, raw := range []string{
		`"2026-10-29 09:30"`, `"29/10/2026 09:30"`, `"29.10.2026 09:30"`, `"29 October 2026 09:30"`,
		`"2026-10-29T07:30:00Z"`, `"2026-10-29T09:30:00+02:00"`,
		`{"year":"2026","month":"10","day":"29","hour":"9","minute":"30","timeZone":" europe/athens ","unused":true}`,
		`{"year":2026,"month":10,"day":29,"hour":9,"minute":30,"timeZone":""}`,
	} {
		request := fmt.Sprintf(`{"operation":"normalizeDate","at":%s,"extra":"ignored"}`, raw)
		reply, err := ResponseBytes(context.Background(), []byte(request), Config{TimeZone: "Europe/Athens"})
		if err != nil {
			t.Fatalf("%s: %v", raw, err)
		}
		var result struct {
			At Date `json:"at"`
		}
		if err := json.Unmarshal(reply, &result); err != nil {
			t.Fatal(err)
		}
		if val(result.At.Hour, -1) != 9 || val(result.At.Minute, -1) != 30 || result.At.Zone != "Europe/Athens" {
			t.Fatalf("%s: %s", raw, reply)
		}
	}
	for _, zone := range []string{"utc", " UTC ", "europe/athens", " Europe/Athens "} {
		d := date("2026-10-29T09:30:00")
		d.Zone = zone
		if err := d.Validate(); err != nil {
			t.Fatalf("%s: %v", zone, err)
		}
	}
	// The exact same unzoned input follows the config, independent of host settings.
	for zone, want := range map[string]int64{"Europe/Athens": ms("2026-10-29T07:30:00Z"), "UTC": ms("2026-10-29T09:30:00Z")} {
		reply, err := ResponseBytes(context.Background(), []byte(`{"operation":"dates","dates":["2026-10-29 09:30"]}`), Config{TimeZone: zone})
		var result []struct {
			Epoch int64 `json:"epochMs"`
		}
		if err != nil {
			t.Fatal(err)
		}
		if err := json.Unmarshal(reply, &result); err != nil || result[0].Epoch != want {
			t.Fatalf("%s: %s %v", zone, reply, err)
		}
	}
}

func TestMillisecondAnchorKeepsFirstOccurrence(t *testing.T) {
	for _, count := range []int{0, 2} {
		e := event("2026-01-01T09:00:00", &Rule{Type: "RecurrenceRule", Frequency: "daily", Count: count})
		e.At.Millisecond = ptr(500)
		q := Query{Events: []Event{e}, From: ms("2026-01-01T00:00:00Z"), To: ms("2026-01-04T23:59:59Z"), Limit: 10}
		page, err := Occurrences(context.Background(), q)
		want := 4
		if count > 0 {
			want = count
		}
		if err != nil || len(page.Occurrences) != want {
			t.Fatalf("%+v %v", page, err)
		}
		if page.Occurrences[0].Start != ms("2026-01-01T09:00:00Z")+500 {
			t.Fatal(page)
		}
		q.Descending = true
		back, err := Occurrences(context.Background(), q)
		if err != nil || len(back.Occurrences) != want || back.Occurrences[want-1].Start != page.Occurrences[0].Start {
			t.Fatalf("%+v %v", back, err)
		}
	}
}

func TestInclusionRuleUnionPagingExclusionsAndExceptions(t *testing.T) {
	monday := Rule{Type: "RecurrenceRule", Frequency: "weekly", ByDay: []Weekday{{Type: "NDay", Day: "mo"}}}
	friday := Rule{Type: "RecurrenceRule", Frequency: "monthly", ByDay: []Weekday{{Type: "NDay", Day: "fr", Nth: ptr(1)}}}
	e := event("2026-01-01T09:00:00", &monday)
	e.InclusionRules = []Rule{friday, monday} // Deliberate overlap must appear once.
	q := Query{Events: []Event{e}, From: ms("2026-01-01T00:00:00Z"), To: ms("2026-01-31T23:59:59Z"), Limit: 2}
	for _, descending := range []bool{false, true} {
		q.Descending, q.Cursor = descending, nil
		var days []int
		for {
			page, err := Occurrences(context.Background(), q)
			if err != nil {
				t.Fatal(err)
			}
			for _, row := range page.Occurrences {
				days = append(days, *row.At.Day)
			}
			q.Cursor = page.Next
			if page.Next == nil {
				break
			}
		}
		want := []int{2, 5, 12, 19, 26}
		if descending {
			want = []int{26, 19, 12, 5, 2}
		}
		if fmt.Sprint(days) != fmt.Sprint(want) {
			t.Fatalf("%v != %v", days, want)
		}
	}
	e.Exceptions = []Exception{{OriginalStart: ms("2026-01-02T09:00:00Z")}}
	e.ExclusionRules = []Rule{{Type: "RecurrenceRule", Frequency: "monthly", ByMonthDay: []int{12}}}
	q.Events, q.Cursor, q.Descending, q.Limit = []Event{e}, nil, false, 20
	page, err := Occurrences(context.Background(), q)
	if err != nil || len(page.Occurrences) != 3 {
		t.Fatalf("%+v %v", page, err)
	}
}

func TestCombinedKindCursorAtSameInstant(t *testing.T) {
	e := event("2026-01-01T09:00:00", nil)
	todo := e
	todo.Kind = "todo"
	q := Query{Events: []Event{todo, e}, From: ms("2026-01-01T00:00:00Z"), To: ms("2026-01-02T00:00:00Z"), Limit: 1}
	page, err := Occurrences(context.Background(), q)
	if err != nil || len(page.Occurrences) != 1 || page.Occurrences[0].Kind != "" || page.Next == nil {
		t.Fatalf("%+v %v", page, err)
	}
	q.Cursor = page.Next
	page, err = Occurrences(context.Background(), q)
	if err != nil || len(page.Occurrences) != 1 || page.Occurrences[0].Kind != "todo" || page.Next != nil {
		t.Fatalf("%+v %v", page, err)
	}
}
