package calendar

import (
	"bytes"
	"encoding/json"
	"fmt"
	"maps"
	"strconv"
	"strings"
	"time"

	ical "github.com/emersion/go-ical"
	"github.com/teambition/rrule-go"
)

type ICalendar struct {
	UID        string `json:"uid"`
	ModifiedAt int64  `json:"modifiedAt"`
	Event      *Event `json:"event"`
}

func readComponents(values []string) ([]*ical.Component, error) {
	var result []*ical.Component
	for _, value := range values {
		cal, err := ical.NewDecoder(strings.NewReader("BEGIN:VCALENDAR\r\nVERSION:2.0\r\n" + value + "\r\nEND:VCALENDAR\r\n")).Decode()
		if err != nil {
			return nil, err
		}
		if len(cal.Children) != 1 || cal.Children[0].Name != ical.CompEvent {
			return nil, fmt.Errorf("expected one VEVENT")
		}
		result = append(result, cal.Children[0])
	}
	return result, nil
}
func icalDate(prop ical.Prop, loc *time.Location) (Date, error) {
	t, err := prop.DateTime(loc)
	if err != nil {
		return Date{}, err
	}
	d := Date{Year: ptr(t.Year()), Month: ptr(int(t.Month())), Day: ptr(t.Day()), Zone: t.Location().String()}
	if prop.ValueType() != ical.ValueDate && len(prop.Value) != 8 {
		d.Hour = ptr(t.Hour())
		d.Minute = ptr(t.Minute())
		if t.Second() != 0 {
			d.Second = ptr(t.Second())
		}
	}
	return d, nil
}
func ruleFromICal(value string, loc *time.Location) (Rule, error) {
	o, err := rrule.StrToROptionInLocation(value, loc)
	if err != nil {
		return Rule{}, err
	}
	r := Rule{Type: "RecurrenceRule", Frequency: strings.ToLower(o.Freq.String()), Interval: o.Interval, Count: o.Count,
		ByMonthDay: o.Bymonthday, ByYearDay: o.Byyearday, ByWeekNo: o.Byweekno, ByHour: o.Byhour, ByMinute: o.Byminute, BySecond: o.Bysecond, BySetPosition: o.Bysetpos}
	codes := []string{"mo", "tu", "we", "th", "fr", "sa", "su"}
	r.FirstDay = codes[o.Wkst.Day()]
	for _, day := range o.Byweekday {
		d := Weekday{Type: "NDay", Day: codes[day.Day()]}
		if day.N() != 0 {
			d.Nth = ptr(day.N())
		}
		r.ByDay = append(r.ByDay, d)
	}
	for _, month := range o.Bymonth {
		r.ByMonth = append(r.ByMonth, strconv.Itoa(month))
	}
	if !o.Until.IsZero() {
		r.Until = o.Until.In(loc).Format("2006-01-02T15:04:05")
	}
	return r, r.Validate()
}
func componentEvent(comp *ical.Component, loc *time.Location) (Event, error) {
	start := comp.Props.Get(ical.PropDateTimeStart)
	if start == nil {
		return Event{}, fmt.Errorf("event has no DTSTART")
	}
	at, err := icalDate(*start, loc)
	if err != nil {
		return Event{}, err
	}
	title, err := comp.Props.Text(ical.PropSummary)
	if err != nil {
		return Event{}, err
	}
	if strings.TrimSpace(title) == "" {
		title = "(Untitled event)"
	}
	description, err := comp.Props.Text(ical.PropDescription)
	if err != nil {
		return Event{}, err
	}
	e := Event{Title: title, Description: description, At: at, AllDay: start.ValueType() == ical.ValueDate || len(start.Value) == 8, Metadata: Object{}}
	startTime, _ := at.Time(false)
	if endProp := comp.Props.Get(ical.PropDateTimeEnd); endProp != nil {
		end, err := endProp.DateTime(startTime.Location())
		if err != nil {
			return e, err
		}
		if e.AllDay {
			a := time.Date(startTime.Year(), startTime.Month(), startTime.Day(), 0, 0, 0, 0, time.UTC)
			b := time.Date(end.Year(), end.Month(), end.Day(), 0, 0, 0, 0, time.UTC)
			e.Duration = fmt.Sprintf("P%dD", int(b.Sub(a).Hours()/24))
		} else {
			e.Duration = fmt.Sprintf("PT%dS", int64(end.Sub(startTime).Seconds()))
		}
	} else if dur := comp.Props.Get(ical.PropDuration); dur != nil {
		e.Duration = dur.Value
	} else if e.AllDay {
		e.Duration = "P1D"
	}
	for _, field := range []struct{ prop, key string }{{ical.PropLocation, "location"}, {ical.PropStatus, "status"}, {ical.PropURL, "url"}, {ical.PropOrganizer, "organizer"}} {
		if p := comp.Props.Get(field.prop); p != nil {
			text, err := p.Text()
			if field.prop == ical.PropURL || field.prop == ical.PropOrganizer {
				text, err = p.Value, nil
			}
			if err != nil {
				return e, err
			}
			e.Metadata[field.key] = text
		}
	}
	var attendees []Object
	for _, p := range comp.Props.Values(ical.PropAttendee) {
		attendees = append(attendees, Object{"address": p.Value, "name": p.Params.Get("CN"), "status": p.Params.Get("PARTSTAT")})
	}
	if len(attendees) > 0 {
		e.Metadata["attendees"] = attendees
	}
	for _, alarm := range comp.Children {
		if simpleReminder(alarm) {
			trigger, err := alarm.Props.Get(ical.PropTrigger).Duration()
			if err == nil && trigger <= 0 {
				e.Metadata["reminderMinutesBefore"] = int(-trigger / time.Minute)
				break
			}
		}
	}
	for _, name := range []string{ical.PropRecurrenceRule, "EXRULE"} {
		for _, p := range comp.Props.Values(name) {
			r, err := ruleFromICal(p.Value, startTime.Location())
			if err != nil {
				return e, err
			}
			if name == "EXRULE" {
				e.ExclusionRules = append(e.ExclusionRules, r)
			} else if e.Recurrence == nil {
				e.Recurrence = &r
			} else {
				e.InclusionRules = append(e.InclusionRules, r)
			}
		}
	}
	for _, name := range []string{ical.PropRecurrenceDates, ical.PropExceptionDates} {
		for _, p := range comp.Props.Values(name) {
			p.Params = maps.Clone(p.Params)
			period := p.ValueType() == ical.ValuePeriod
			for _, value := range strings.Split(p.Value, ",") {
				p.Value = value
				if name == ical.PropRecurrenceDates && period {
					parts := strings.Split(value, "/")
					if len(parts) != 2 {
						return e, fmt.Errorf("invalid RDATE period")
					}
					p.SetValueType(ical.ValueDateTime)
					p.Value = parts[0]
					d, err := icalDate(p, startTime.Location())
					if err != nil {
						return e, err
					}
					start, err := d.Time(false)
					if err != nil {
						return e, err
					}
					replacement := e
					replacement.At = d
					replacement.Recurrence = nil
					replacement.InclusionRules = nil
					replacement.AdditionalDates = nil
					replacement.ExcludedDates = nil
					replacement.ExclusionRules = nil
					replacement.Exceptions = nil
					if strings.HasPrefix(parts[1], "P") {
						replacement.Duration = parts[1]
					} else {
						p.Value = parts[1]
						end, err := p.DateTime(startTime.Location())
						if err != nil {
							return e, err
						}
						replacement.Duration = fmt.Sprintf("PT%dS", end.Unix()-start.Unix())
					}
					e.AdditionalDates = append(e.AdditionalDates, d)
					e.Exceptions = append(e.Exceptions, Exception{OriginalStart: start.UnixMilli(), Replacement: &replacement})
					continue
				}
				d, err := icalDate(p, startTime.Location())
				if err != nil {
					return e, err
				}
				if name == ical.PropRecurrenceDates {
					e.AdditionalDates = append(e.AdditionalDates, d)
				} else {
					e.ExcludedDates = append(e.ExcludedDates, d)
				}
			}
		}
	}
	if prop := comp.Props.Get("X-CLARA-YEARLESS"); prop != nil && prop.Value == "TRUE" {
		e.At.Year = nil
	}
	if prop := comp.Props.Get("X-CLARA-DURATION"); prop != nil {
		e.Duration = prop.Value
	}
	return NormalizeEvent(e)
}
func DecodeICalendar(values []string, zone string) (ICalendar, error) {
	result := ICalendar{}
	loc, err := location(zone)
	if err != nil {
		return result, err
	}
	comps, err := readComponents(values)
	if err != nil {
		return result, err
	}
	var master *ical.Component
	for _, comp := range comps {
		uid, err := comp.Props.Text(ical.PropUID)
		if err != nil || uid == "" {
			return result, fmt.Errorf("event has no UID")
		}
		if result.UID != "" && uid != result.UID {
			return result, fmt.Errorf("mixed event UIDs")
		}
		result.UID = uid
		for _, key := range []string{ical.PropLastModified, ical.PropDateTimeStamp, ical.PropCreated} {
			if p := comp.Props.Get(key); p != nil {
				t, err := p.DateTime(loc)
				if err != nil {
					return result, err
				}
				if t.UnixMilli() > result.ModifiedAt {
					result.ModifiedAt = t.UnixMilli()
				}
				break
			}
		}
		if comp.Props.Get(ical.PropRecurrenceID) == nil {
			if master != nil {
				return result, fmt.Errorf("multiple series masters")
			}
			master = comp
		}
	}
	if master == nil {
		return result, fmt.Errorf("series has no master")
	}
	status, _ := master.Props.Text(ical.PropStatus)
	if strings.EqualFold(status, "CANCELLED") {
		return result, nil
	}
	e, err := componentEvent(master, loc)
	if err != nil {
		return result, err
	}
	for _, comp := range comps {
		rid := comp.Props.Get(ical.PropRecurrenceID)
		if rid == nil {
			continue
		}
		if rid.Params.Get("RANGE") != "" {
			return result, fmt.Errorf("RANGE recurrence exceptions cannot be represented without changing the series")
		}
		d, err := icalDate(*rid, loc)
		if err != nil {
			return result, err
		}
		t, err := d.Time(false)
		if err != nil {
			return result, err
		}
		ex := Exception{OriginalStart: t.UnixMilli()}
		status, _ := comp.Props.Text(ical.PropStatus)
		if !strings.EqualFold(status, "CANCELLED") {
			replacement, err := componentEvent(comp, loc)
			if err != nil {
				return result, err
			}
			// Google can retain a detached component when an override is
			// restored. An identical nominal occurrence is not an exception.
			start, _ := replacement.At.Time(false)
			nominal, err := occurrence(e, e.At, t)
			if err != nil {
				return result, err
			}
			actual, err := occurrence(replacement, replacement.At, start)
			if err != nil {
				return result, err
			}
			if start.Equal(t) && actual.End == nominal.End && replacement.Title == e.Title && replacement.Description == e.Description && replacement.AllDay == e.AllDay && sameJSON(replacement.Metadata, e.Metadata) {
				continue
			}
			ex.Replacement = &replacement
		}
		for i, existing := range e.Exceptions {
			if existing.OriginalStart == ex.OriginalStart {
				e.Exceptions = append(e.Exceptions[:i], e.Exceptions[i+1:]...)
				break
			}
		}
		e.Exceptions = append(e.Exceptions, ex)
	}
	result.Event = &e
	return result, nil
}
func setICalDate(props ical.Props, name string, d Date, allDay bool) error {
	t, err := d.Time(false)
	if err != nil {
		return err
	}
	if allDay {
		props.SetDate(name, t)
	} else {
		props.SetDateTime(name, t)
	}
	return nil
}
func encodeComponent(e Event, uid string, base *ical.Component, modified int64) (*ical.Component, error) {
	comp := base
	var previous *Event
	originalProps := ical.Props{}
	if base != nil {
		loc, err := e.At.location()
		if err != nil {
			return nil, err
		}
		value, err := componentEvent(base, loc)
		if err != nil {
			return nil, err
		}
		previous = &value
		for k, values := range base.Props {
			originalProps[k] = append([]ical.Prop(nil), values...)
		}
	}
	if comp == nil {
		comp = ical.NewComponent(ical.CompEvent)
	}
	yearless := e.At.Year == nil
	if yearless {
		e.At.Year = ptr(2000)
		comp.Props.SetText("X-CLARA-YEARLESS", "TRUE")
	} else {
		comp.Props.Del("X-CLARA-YEARLESS")
	}
	comp.Props.SetText(ical.PropUID, uid)
	if previous == nil || previous.Title != e.Title {
		comp.Props.SetText(ical.PropSummary, e.Title)
	}
	if previous == nil || previous.Description != e.Description {
		comp.Props.SetText(ical.PropDescription, e.Description)
	}
	if err := setICalDate(comp.Props, ical.PropDateTimeStart, e.At, e.AllDay); err != nil {
		return nil, err
	}
	p, err := duration(e.Duration)
	if err != nil {
		return nil, err
	}
	if p.years != 0 || p.months != 0 {
		comp.Props.SetText("X-CLARA-DURATION", e.Duration)
	} else {
		comp.Props.Del("X-CLARA-DURATION")
	}
	if e.AllDay && p.String() == "PT0S" {
		p.days = 1
	}
	start, err := e.At.Time(false)
	if err != nil {
		return nil, err
	}
	end, err := p.end(start)
	if err != nil {
		return nil, err
	}
	comp.Props.Del(ical.PropDuration)
	if e.AllDay {
		comp.Props.SetDate(ical.PropDateTimeEnd, end)
	} else {
		comp.Props.SetDateTime(ical.PropDateTimeEnd, end)
	}
	for _, name := range []string{ical.PropRecurrenceRule, "EXRULE", ical.PropRecurrenceDates, ical.PropExceptionDates} {
		comp.Props.Del(name)
	}
	rules := e.InclusionRules
	if e.Recurrence != nil {
		rules = append([]Rule{*e.Recurrence}, rules...)
	}
	for _, group := range []struct {
		name  string
		rules []Rule
	}{{ical.PropRecurrenceRule, rules}, {"EXRULE", e.ExclusionRules}} {
		for _, r := range group.rules {
			o, err := r.options(start)
			if err != nil {
				return nil, err
			}
			o.Dtstart = time.Time{}
			if r.Until == "" {
				o.Until = time.Time{}
			} else {
				d, err := parseDate(r.Until)
				if err != nil {
					return nil, err
				}
				d.Zone = e.At.Zone
				o.Until, err = d.Time(false)
				if err != nil {
					return nil, err
				}
				o.Until = o.Until.UTC()
			}
			prop := ical.NewProp(group.name)
			prop.Value = o.RRuleString()
			comp.Props.Add(prop)
		}
	}
	for _, group := range []struct {
		name  string
		dates []Date
	}{{ical.PropRecurrenceDates, e.AdditionalDates}, {ical.PropExceptionDates, e.ExcludedDates}} {
		for _, d := range group.dates {
			prop := ical.NewProp(group.name)
			t, err := d.Time(false)
			if err != nil {
				return nil, err
			}
			if e.AllDay {
				prop.SetDate(t)
			} else {
				prop.SetDateTime(t)
			}
			comp.Props.Add(prop)
		}
	}
	for _, field := range []struct{ prop, key string }{{ical.PropLocation, "location"}, {ical.PropStatus, "status"}, {ical.PropURL, "url"}} {
		if previous != nil && sameJSON(previous.Metadata[field.key], e.Metadata[field.key]) {
			continue
		}
		if value, ok := e.Metadata[field.key].(string); ok {
			if field.prop == ical.PropURL {
				prop := ical.NewProp(field.prop)
				prop.Value = value
				comp.Props.Set(prop)
			} else {
				comp.Props.SetText(field.prop, value)
			}
		} else {
			comp.Props.Del(field.prop)
		}
	}
	for _, field := range []struct{ prop, key string }{{ical.PropOrganizer, "organizer"}, {ical.PropAttendee, "attendees"}} {
		if previous != nil && sameJSON(previous.Metadata[field.key], e.Metadata[field.key]) {
			continue
		}
		comp.Props.Del(field.prop)
		if field.key == "organizer" {
			if value, ok := e.Metadata[field.key].(string); ok && value != "" {
				prop := ical.NewProp(field.prop)
				prop.Value = value
				comp.Props.Set(prop)
			}
		} else if value, ok := e.Metadata[field.key]; ok {
			data, err := json.Marshal(value)
			if err != nil {
				return nil, err
			}
			var attendees []struct{ Address, Name, Status string }
			if err := json.Unmarshal(data, &attendees); err != nil {
				return nil, err
			}
			for _, attendee := range attendees {
				prop := ical.NewProp(field.prop)
				prop.Value = attendee.Address
				if attendee.Name != "" {
					prop.Params.Set("CN", attendee.Name)
				}
				if attendee.Status != "" {
					prop.Params.Set("PARTSTAT", attendee.Status)
				}
				comp.Props.Add(prop)
			}
		}
	}
	if previous == nil || !sameJSON(previous.Metadata["reminderMinutesBefore"], e.Metadata["reminderMinutesBefore"]) {
		children := []*ical.Component{}
		for _, child := range comp.Children {
			if !simpleReminder(child) {
				children = append(children, child)
			}
		}
		comp.Children = children
		if value, ok := e.Metadata["reminderMinutesBefore"]; ok {
			data, err := json.Marshal(value)
			if err != nil {
				return nil, err
			}
			var minutes float64
			if err = json.Unmarshal(data, &minutes); err != nil {
				return nil, err
			}
			if minutes < 0 || minutes > float64((1<<63-1)/int64(time.Minute)) {
				return nil, fmt.Errorf("reminder exceeds representable duration")
			}
			alarm := ical.NewComponent(ical.CompAlarm)
			alarm.Props.SetText(ical.PropAction, "DISPLAY")
			alarm.Props.SetText(ical.PropDescription, e.Title)
			trigger := ical.NewProp(ical.PropTrigger)
			trigger.SetDuration(-time.Duration(minutes * float64(time.Minute)))
			alarm.Props.Set(trigger)
			comp.Children = append(comp.Children, alarm)
		}
	}
	if previous != nil && sameJSON(scheduleOnly(e), scheduleOnly(*previous)) {
		for _, name := range []string{ical.PropDateTimeStart, ical.PropDateTimeEnd, ical.PropDuration, ical.PropRecurrenceRule, "EXRULE", ical.PropRecurrenceDates, ical.PropExceptionDates} {
			comp.Props.Del(name)
			if values, ok := originalProps[name]; ok {
				comp.Props[name] = values
			}
		}
	}
	stamp := time.UnixMilli(modified).UTC()
	comp.Props.SetDateTime(ical.PropLastModified, stamp)
	comp.Props.SetDateTime(ical.PropDateTimeStamp, stamp)
	sequence := 0
	if prop := comp.Props.Get(ical.PropSequence); prop != nil {
		sequence, _ = prop.Int()
	}
	prop := ical.NewProp(ical.PropSequence)
	prop.Value = strconv.Itoa(sequence + 1)
	comp.Props.Set(prop)
	return comp, nil
}
func simpleReminder(comp *ical.Component) bool {
	if comp.Name != ical.CompAlarm {
		return false
	}
	action, _ := comp.Props.Text(ical.PropAction)
	trigger := comp.Props.Get(ical.PropTrigger)
	return action == "DISPLAY" && trigger != nil && (trigger.Params.Get("RELATED") == "" || trigger.Params.Get("RELATED") == "START") && (trigger.ValueType() == ical.ValueDuration || trigger.ValueType() == ical.ValueDefault) && comp.Props.Get(ical.PropRepeat) == nil
}
func sameJSON(a, b any) bool {
	x, _ := json.Marshal(a)
	y, _ := json.Marshal(b)
	return bytes.Equal(x, y)
}
func EncodeICalendar(e Event, uid string, templates []string, modified int64) ([]string, error) {
	loc, err := e.At.location()
	if err != nil {
		return nil, err
	}
	comps, err := readComponents(templates)
	if err != nil {
		return nil, err
	}
	var master *ical.Component
	exceptions := map[int64]*ical.Component{}
	for _, comp := range comps {
		if p := comp.Props.Get(ical.PropRecurrenceID); p != nil {
			d, err := icalDate(*p, loc)
			if err != nil {
				return nil, err
			}
			t, _ := d.Time(false)
			exceptions[t.UnixMilli()] = comp
		} else {
			master = comp
		}
	}
	next, err := encodeComponent(e, uid, master, modified)
	if err != nil {
		return nil, err
	}
	output := []*ical.Component{next}
	for _, ex := range e.Exceptions {
		base := exceptions[ex.OriginalStart]
		var replacement Event
		if ex.Replacement != nil {
			replacement = *ex.Replacement
		} else {
			replacement = e
			replacement.Recurrence = nil
			replacement.InclusionRules = nil
			replacement.ExclusionRules = nil
			replacement.AdditionalDates = nil
			replacement.ExcludedDates = nil
			replacement.Exceptions = nil
			replacement.At = dateFrom(time.UnixMilli(ex.OriginalStart), e.At)
			replacement.Metadata = Object{"status": "CANCELLED"}
		}
		comp, err := encodeComponent(replacement, uid, base, modified)
		if err != nil {
			return nil, err
		}
		d := dateFrom(time.UnixMilli(ex.OriginalStart), e.At)
		if err := setICalDate(comp.Props, ical.PropRecurrenceID, d, e.AllDay); err != nil {
			return nil, err
		}
		output = append(output, comp)
	}
	var result []string
	for _, comp := range output {
		cal := ical.NewCalendar()
		cal.Props.SetText(ical.PropVersion, "2.0")
		cal.Props.SetText(ical.PropProductID, "-//Clara//Calendar//EN")
		cal.Children = []*ical.Component{comp}
		var buf bytes.Buffer
		if err := ical.NewEncoder(&buf).Encode(cal); err != nil {
			return nil, err
		}
		value := buf.String()
		start := strings.Index(value, "BEGIN:VEVENT")
		end := strings.LastIndex(value, "END:VEVENT")
		if start < 0 || end < 0 {
			return nil, fmt.Errorf("missing encoded VEVENT")
		}
		result = append(result, value[start:end+len("END:VEVENT")]+"\r\n")
	}
	return result, nil
}
func scheduleOnly(e Event) any {
	return []any{e.At, e.Duration, e.AllDay, e.Recurrence, e.InclusionRules, e.ExclusionRules, e.AdditionalDates, e.ExcludedDates}
}

func canonicalICalendar(values []string, zone string) (map[string]string, error) {
	components, err := readComponents(values)
	if err != nil {
		return nil, err
	}
	result := map[string]string{}
	loc, err := location(zone)
	if err != nil {
		return nil, err
	}
	for _, comp := range components {
		key := "master"
		if p := comp.Props.Get(ical.PropRecurrenceID); p != nil {
			d, err := icalDate(*p, loc)
			if err != nil {
				return nil, err
			}
			t, err := d.Time(false)
			if err != nil {
				return nil, err
			}
			key = strconv.FormatInt(t.UnixMilli(), 10)
		}
		for _, name := range []string{ical.PropCreated, ical.PropLastModified, ical.PropDateTimeStamp, ical.PropSequence, "X-EVOLUTION-CALDAV-ETAG", "X-EVOLUTION-CALDAV-HREF", "X-EVOLUTION-DATA-REVISION"} {
			comp.Props.Del(name)
		}
		for _, name := range []string{ical.PropDescription, ical.PropLocation} {
			if prop := comp.Props.Get(name); prop != nil && prop.Value == "" {
				comp.Props.Del(name)
			}
		}
		for name, values := range comp.Props {
			for i := range values {
				delete(values[i].Params, "X-EVOLUTION-ENDDATE")
			}
			comp.Props[name] = values
		}
		// RFC defaults often become explicit when a provider stores an event.
		if comp.Props.Get(ical.PropStatus) == nil {
			comp.Props.SetText(ical.PropStatus, "CONFIRMED")
		}
		if comp.Props.Get(ical.PropTransparency) == nil {
			comp.Props.SetText(ical.PropTransparency, "OPAQUE")
		}
		data, err := json.Marshal(comp)
		if err != nil {
			return nil, err
		}
		result[key] = string(data)
	}
	return result, nil
}

// ICalendarWriteComplete confirms the entire desired series, using the same
// provider normalization rules as partial-write recovery.
func ICalendarWriteComplete(desired, current []string, zone string) (bool, error) {
	wanted, err := canonicalICalendar(desired, zone)
	if err != nil {
		return false, err
	}
	actual, err := canonicalICalendar(current, zone)
	if err != nil {
		return false, err
	}
	return len(wanted) == len(desired) && len(actual) == len(current) && maps.Equal(wanted, actual), nil
}

// ICalendarWriteInProgress recognizes intermediate states of our own write.
func ICalendarWriteInProgress(before, desired, current []string, zone string) (bool, error) {
	old, err := canonicalICalendar(before, zone)
	if err != nil {
		return false, err
	}
	next, err := canonicalICalendar(desired, zone)
	if err != nil {
		return false, err
	}
	actual, err := canonicalICalendar(current, zone)
	if err != nil {
		return false, err
	}
	for key, value := range actual {
		if value != old[key] && value != next[key] {
			return false, nil
		}
	}
	for key := range old {
		if _, wanted := next[key]; wanted {
			if _, present := actual[key]; !present {
				return false, nil
			}
		}
	}
	return true, nil
}
