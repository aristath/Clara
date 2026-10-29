package calendar

import (
	"context"
	"strings"
	"testing"
	"time"
)

func TestICalendarRoundTrip(t *testing.T) {
	master := "BEGIN:VEVENT\r\nUID:sample\r\nSUMMARY:Lunch\\, together\r\nDESCRIPTION:Line 1\\nLine 2\r\nDTSTART;TZID=Europe/Athens:20260322T120000\r\nDTEND;TZID=Europe/Athens:20260322T130000\r\nRRULE:FREQ=WEEKLY;BYDAY=SU;COUNT=4\r\nRDATE;TZID=Europe/Athens:20260324T120000,20260325T120000\r\nEXDATE;TZID=Europe/Athens:20260329T120000\r\nLOCATION:Home\r\nATTENDEE;CN=Friend;PARTSTAT=ACCEPTED:mailto:friend@example.com\r\nLAST-MODIFIED:20260301T100000Z\r\nX-KEEP:yes\r\nBEGIN:VALARM\r\nACTION:DISPLAY\r\nTRIGGER:-PT15M\r\nDESCRIPTION:Reminder\r\nEND:VALARM\r\nEND:VEVENT\r\n"
	detached := "BEGIN:VEVENT\r\nUID:sample\r\nRECURRENCE-ID;TZID=Europe/Athens:20260405T120000\r\nSUMMARY:Late lunch\r\nDTSTART;TZID=Europe/Athens:20260405T140000\r\nDTEND;TZID=Europe/Athens:20260405T150000\r\nEND:VEVENT\r\n"
	result, err := DecodeICalendar([]string{master, detached}, "Europe/Athens")
	if err != nil {
		t.Fatal(err)
	}
	e := *result.Event
	if e.Title != "Lunch, together" || e.Description != "Line 1\nLine 2" || len(e.AdditionalDates) != 2 || len(e.ExcludedDates) != 1 || len(e.Exceptions) != 1 {
		t.Fatalf("%+v", e)
	}
	e.Title = "New title"
	encoded, err := EncodeICalendar(e, "sample", []string{master, detached}, time.Now().UnixMilli())
	if err != nil {
		t.Fatal(err)
	}
	for _, value := range []string{"X-KEEP:yes", "BEGIN:VALARM", "ATTENDEE;", "RRULE:FREQ=WEEKLY;BYDAY=SU;COUNT=4"} {
		if !strings.Contains(encoded[0], value) {
			t.Fatalf("lost %s: %s", value, encoded[0])
		}
	}
	decoded, err := DecodeICalendar(encoded, "Europe/Athens")
	if err != nil {
		t.Fatal(err)
	}
	if !sameJSON(scheduleOnly(*decoded.Event), scheduleOnly(e)) || len(decoded.Event.Exceptions) != 1 {
		t.Fatalf("changed recurrence: %+v", decoded.Event)
	}
	from := time.Date(2026, 3, 20, 0, 0, 0, 0, time.UTC)
	to := from.AddDate(0, 1, 0)
	a, err := Occurrences(context.Background(), Query{Events: []Event{e}, From: from.UnixMilli(), To: to.UnixMilli(), Limit: 100})
	if err != nil {
		t.Fatal(err)
	}
	b, err := Occurrences(context.Background(), Query{Events: []Event{*decoded.Event}, From: from.UnixMilli(), To: to.UnixMilli(), Limit: 100})
	if err != nil {
		t.Fatal(err)
	}
	if !sameJSON(a, b) {
		t.Fatalf("occurrence round trip changed: %+v %+v", a, b)
	}
}
func TestICalendarAllDayDSTAndUntil(t *testing.T) {
	values := []string{"BEGIN:VEVENT\r\nUID:day\r\nSUMMARY:Holiday\r\nDTSTART;VALUE=DATE:20260329\r\nDTEND;VALUE=DATE:20260331\r\nEND:VEVENT\r\n"}
	decoded, err := DecodeICalendar(values, "Europe/Athens")
	if err != nil {
		t.Fatal(err)
	}
	if decoded.Event.Duration != "P2D" || decoded.Event.At.Hour != nil {
		t.Fatalf("%+v", decoded.Event)
	}
	encoded, err := EncodeICalendar(*decoded.Event, "day", nil, 0)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(encoded[0], "DTEND;VALUE=DATE:20260331") {
		t.Fatal(encoded)
	}
	r, err := ruleFromICal("FREQ=DAILY;UNTIL=20260102T090000Z", time.FixedZone("ignored", 7200))
	if err != nil {
		t.Fatal(err)
	}
	if r.Until != "2026-01-02T11:00:00" {
		t.Fatal(r.Until)
	}
}

func TestICalendarYearlessBirthdayAndCalendarDuration(t *testing.T) {
	e := Event{Title: "Birthday", AllDay: true, At: Date{Month: ptr(5), Day: ptr(24), Zone: "Europe/Athens"}, Duration: "P1D", Recurrence: &Rule{Type: "RecurrenceRule", Frequency: "yearly"}}
	encoded, err := EncodeICalendar(e, "birthday", nil, 1)
	if err != nil {
		t.Fatal(err)
	}
	decoded, err := DecodeICalendar(encoded, "Europe/Athens")
	if err != nil {
		t.Fatal(err)
	}
	if decoded.Event.At.Year != nil {
		t.Fatalf("invented a birthday year: %+v", decoded.Event.At)
	}
	e.At.Year = ptr(2026)
	e.Duration = "P1M"
	encoded, err = EncodeICalendar(e, "duration", nil, 1)
	if err != nil {
		t.Fatal(err)
	}
	decoded, err = DecodeICalendar(encoded, "Europe/Athens")
	if err != nil {
		t.Fatal(err)
	}
	if decoded.Event.Duration != "P1M" {
		t.Fatal(decoded.Event.Duration)
	}
}
func TestSourceRecurrenceKeepsItsClockAndDisplaysInAppZone(t *testing.T) {
	data := []byte(`{"operation":"query","query":{"events":[{"id":1,"title":"UTC Sunday","at":{"year":2026,"month":1,"day":4,"hour":23,"minute":30,"timeZone":"UTC"},"recurrence":{"@type":"RecurrenceRule","frequency":"weekly","byDay":[{"@type":"NDay","day":"su"}],"count":2}}],"fromMs":1767225600000,"toMs":1768435200000,"limit":10}}`)
	response, err := ResponseBytes(context.Background(), data, Config{TimeZone: "Europe/Athens", PageSize: 1000, MaxResponseBytes: 1 << 20})
	if err != nil {
		t.Fatal(err)
	}
	var page Page
	if err := Decode(response, &page); err != nil {
		t.Fatal(err)
	}
	if len(page.Occurrences) != 2 || *page.Occurrences[0].At.Day != 5 || *page.Occurrences[1].At.Day != 12 || page.Occurrences[0].At.Zone != "Europe/Athens" {
		t.Fatalf("%s", response)
	}
}
func TestICalendarPeriodDates(t *testing.T) {
	value := "BEGIN:VEVENT\r\nUID:periods\r\nSUMMARY:Periods\r\nDTSTART:20261101T100000Z\r\nDTEND:20261101T110000Z\r\nRDATE;VALUE=PERIOD:20261102T100000Z/PT2H,20261103T100000Z/20261103T130000Z\r\nEND:VEVENT\r\n"
	decoded, err := DecodeICalendar([]string{value}, "Europe/Athens")
	if err != nil {
		t.Fatal(err)
	}
	if len(decoded.Event.Exceptions) != 2 || decoded.Event.Exceptions[0].Replacement.Duration != "PT2H" || decoded.Event.Exceptions[1].Replacement.Duration != "PT10800S" {
		t.Fatalf("%+v", decoded.Event)
	}
	encoded, err := EncodeICalendar(*decoded.Event, "periods", []string{value}, 1)
	if err != nil {
		t.Fatal(err)
	}
	result, err := DecodeICalendar(encoded, "Europe/Athens")
	if err != nil {
		t.Fatal(err)
	}
	if len(result.Event.Exceptions) != 2 {
		t.Fatalf("%+v", result.Event)
	}
}

func TestRedundantProviderOverrideIsNotAnEditedOccurrence(t *testing.T) {
	master := "BEGIN:VEVENT\r\nUID:restored\r\nSUMMARY:Lunch\r\nDTSTART:20261101T100000Z\r\nDTEND:20261101T110000Z\r\nRRULE:FREQ=DAILY;COUNT=3\r\nSTATUS:CONFIRMED\r\nLOCATION:\r\nEND:VEVENT\r\n"
	override := "BEGIN:VEVENT\r\nUID:restored\r\nRECURRENCE-ID:20261102T100000Z\r\nSUMMARY:Lunch\r\nDTSTART;TZID=Europe/Athens:20261102T120000\r\nDTEND;TZID=Europe/Athens:20261102T130000\r\nSTATUS:CONFIRMED\r\nLOCATION:\r\nEND:VEVENT\r\n"
	decoded, err := DecodeICalendar([]string{master, override}, "Europe/Athens")
	if err != nil {
		t.Fatal(err)
	}
	if len(decoded.Event.Exceptions) != 0 {
		t.Fatalf("redundant override exposed as an edit: %+v", decoded.Event.Exceptions)
	}
}
