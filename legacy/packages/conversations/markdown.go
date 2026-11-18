package conversations

import (
	"fmt"
	"github.com/aristath/go-storage/jsonvalue"
	"regexp"
	"strconv"
	"strings"
	"time"
)

var idPattern = regexp.MustCompile(`^[a-zA-Z0-9_-]{1,180}$`)

func section(kind string, metadata any, body string) string {
	return "<!-- clara:" + kind + " -->\n" + string(Encode(metadata)) + "\n" + escapeBody(body, false) + "\n"
}

var timestampPattern = regexp.MustCompile(`^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d)(?::(\d\d)(?:\.(\d+))?)?(Z|z|[+-]\d\d:?\d\d)?$`)

func timestamp(v any) (float64, error) {
	invalid := fmt.Errorf("Invalid ISO chat timestamp")
	s, ok := v.(string)
	if !ok {
		return 0, invalid
	}
	m := timestampPattern.FindStringSubmatch(s)
	if m == nil {
		return 0, invalid
	}
	integer := func(s string) int { v, _ := strconv.Atoi(s); return v }
	year, month, day, hour, minute, second := integer(m[1]), integer(m[2]), integer(m[3]), integer(m[4]), integer(m[5]), integer(m[6])
	fraction := m[7] + "000"
	millis := integer(fraction[:3])
	if month < 1 || month > 12 || day < 1 || day > 31 || hour > 24 || minute > 59 || second > 59 || (hour == 24 && (minute != 0 || second != 0 || strings.Trim(m[7], "0") != "")) {
		return 0, invalid
	}
	zone := time.Local
	if m[8] == "Z" || m[8] == "z" {
		zone = time.UTC
	} else if m[8] != "" {
		z := strings.ReplaceAll(m[8], ":", "")
		h, n := integer(z[1:3]), integer(z[3:5])
		if h > 23 || n > 59 {
			return 0, invalid
		}
		offset := (h*60 + n) * 60
		if z[0] == '-' {
			offset = -offset
		}
		zone = time.FixedZone("", offset)
	}
	date := time.Date(year, time.Month(month), day, hour, minute, second, millis*1000000, zone)
	if m[8] == "" {
		date = localDate(time.Date(year, time.Month(month), day, hour, minute, second, millis*1000000, time.UTC), zone)
	}
	return float64(date.UnixMilli()), nil
}

// Date.parse resolves a repeated local time to its first occurrence and advances
// a nonexistent local time by the transition's gap. Go time.Date alone does not.
func localDate(civil time.Time, zone *time.Location) time.Time {
	guess := time.Date(civil.Year(), civil.Month(), civil.Day(), civil.Hour(), civil.Minute(), civil.Second(), civil.Nanosecond(), zone)
	_, offset := guess.Zone()
	offsets := map[int]bool{offset: true}
	start, end := guess.ZoneBounds()
	if !start.IsZero() {
		_, n := start.Add(-time.Nanosecond).Zone()
		offsets[n] = true
	}
	if !end.IsZero() {
		_, n := end.Zone()
		offsets[n] = true
	}
	var exact, advanced, advancedWall time.Time
	for n := range offsets {
		candidate := civil.Add(-time.Duration(n) * time.Second)
		local := candidate.In(zone)
		wall := time.Date(local.Year(), local.Month(), local.Day(), local.Hour(), local.Minute(), local.Second(), local.Nanosecond(), time.UTC)
		if wall.Equal(civil) && (exact.IsZero() || candidate.Before(exact)) {
			exact = candidate
		}
		if wall.After(civil) && (advanced.IsZero() || wall.Before(advancedWall)) {
			advanced = candidate
			advancedWall = wall
		}
	}
	if !exact.IsZero() {
		return exact
	}
	if !advanced.IsZero() {
		return advanced
	}
	return guess
}
func iso(v any) (string, error) {
	if !validTime(v) {
		return "", fmt.Errorf("Invalid time value")
	}
	t := time.UnixMilli(int64(num(v))).UTC()
	if y := t.Year(); y < 0 || y > 9999 {
		return fmt.Sprintf("%+07d%s", y, t.Format("-01-02T15:04:05Z")), nil
	}
	return t.Format("2006-01-02T15:04:05Z"), nil
}
func validTime(v any) bool {
	return safeInt(v) && num(v) >= -8640000000000000 && num(v) <= 8640000000000000
}
func validateMetadata(m *Object) error {
	if m == nil || m.Get("format") != float64(2) || !idPattern.MatchString(str(m.Get("id"))) || !isString(m.Get("name")) || !isString(m.Get("name_source")) || !m.Has("agent_id") || (m.Get("agent_id") != nil && !isString(m.Get("agent_id"))) || !m.Has("archived_at") || (m.Get("archived_at") != nil && !validTime(m.Get("archived_at"))) || obj(m.Get("meta")) == nil {
		return fmt.Errorf("Invalid chat metadata")
	}
	if !validTime(m.Get("created_at")) || !validTime(m.Get("updated_at")) {
		return fmt.Errorf("Invalid chat timestamp")
	}
	return nil
}
func validateMessage(m *Object, id string) error {
	c := obj(m.Get("content"))
	_, parts := c.Get("parts").([]any)
	if !safeInt(m.Get("id")) || num(m.Get("id")) < 1 || m.Get("session_id") != id || (m.Get("role") != "user" && m.Get("role") != "assistant") || (m.Get("state") != "streaming" && m.Get("state") != "final") || !validTime(m.Get("created_at")) || (c.Get("version") != float64(1) && c.Get("version") != float64(2) && c.Get("version") != float64(3)) || !parts {
		return fmt.Errorf("Invalid chat message metadata")
	}
	return nil
}
func validPart(p *Object) bool {
	if p == nil {
		return false
	}
	switch p.Get("type") {
	case "text":
		return true
	case "tool_call", "tool_result":
		return isString(p.Get("id")) && isString(p.Get("name"))
	case "external_context":
		return isString(p.Get("source"))
	case "audio":
		return isString(p.Get("assetId")) && strings.TrimSpace(str(p.Get("assetId"))) != "" && strings.HasPrefix(str(p.Get("mimeType")), "audio/")
	case "image":
		return isString(p.Get("assetId"))
	case "video":
		return isString(p.Get("assetId")) && strings.HasPrefix(str(p.Get("mimeType")), "video/")
	}
	return false
}
func validatePart(p *Object) error {
	if !validPart(p) {
		return fmt.Errorf("Invalid chat part")
	}
	if p.Get("type") == "text" && !isString(p.Get("text")) {
		return fmt.Errorf("Chat text must be a string")
	}
	if (p.Get("type") == "tool_call" || p.Get("type") == "tool_result") && (!truth(p.Get("id")) || !truth(p.Get("name"))) {
		return fmt.Errorf("Tool entries require a call ID and name")
	}
	return nil
}
func metadata(header *Object) (*Object, error) {
	m := header.Copy()
	for _, k := range []string{"created_at", "updated_at", "archived_at"} {
		if k == "archived_at" && header.Has(k) && header.Get(k) == nil {
			continue
		}
		v, e := timestamp(header.Get(k))
		if e != nil {
			return nil, e
		}
		m.Set(k, v)
	}
	return m, validateMetadata(m)
}
func ParseMetadata(text string) (*Object, error) {
	if !strings.HasPrefix(text, "<!-- clara:chat -->\n") {
		return nil, fmt.Errorf("Missing chat metadata header")
	}
	start := strings.IndexByte(text, '\n') + 1
	end := strings.IndexByte(text[start:], '\n')
	if end < 0 {
		return nil, fmt.Errorf("Incomplete chat metadata header")
	}
	v, e := Decode([]byte(text[start : start+end]))
	if e != nil {
		return nil, fmt.Errorf("Invalid chat metadata JSON")
	}
	if obj(v) == nil {
		return nil, fmt.Errorf("Invalid chat metadata record")
	}
	return metadata(obj(v))
}

func Blocks(text string) ([]any, error) {
	headers := blockHeaders(text)
	if len(headers) == 0 || headers[0].start != 0 {
		return nil, fmt.Errorf("Missing chat metadata header")
	}
	blocks := []any{}
	line, previous := 1, 0
	for i, h := range headers {
		line += strings.Count(text[previous:h.start], "\n")
		previous = h.start
		kind := h.kind
		end := len(text)
		if i+1 < len(headers) {
			end = headers[i+1].start
		}
		rest := text[h.end:end]
		if kind == "end-message" {
			if rest != "" {
				return nil, fmt.Errorf("Unexpected text after end-message at line %d", line)
			}
			blocks = append(blocks, New("kind", kind, "metadata", New(), "body", "", "line", float64(line)))
			continue
		}
		n := strings.IndexByte(rest, '\n')
		var info any
		var e error
		if n >= 0 && n < len(rest)-1 && strings.HasSuffix(rest, "\n") {
			info, e = Decode([]byte(rest[:n]))
		} else {
			e = fmt.Errorf("incomplete")
		}
		if e != nil || obj(info) == nil {
			return nil, fmt.Errorf("Invalid %s metadata at line %d: expected a complete JSON object and block ending", kind, line)
		}
		body := escapeBody(rest[n+1:len(rest)-1], true)
		blocks = append(blocks, New("kind", kind, "metadata", info, "body", body, "line", float64(line)))
	}
	return blocks, nil
}

func Serialize(chat *Object) (string, error) {
	m := obj(chat.Get("metadata"))
	if e := validateMetadata(m); e != nil {
		return "", e
	}
	header := m.Copy()
	for _, k := range []string{"created_at", "updated_at", "archived_at"} {
		if k == "archived_at" && m.Get(k) == nil {
			continue
		}
		s, e := iso(m.Get(k))
		if e != nil {
			return "", e
		}
		header.Set(k, s)
	}
	var out strings.Builder
	out.WriteString(section("chat", header, ""))
	if state := obj(chat.Get("state")); state != nil {
		rest := state.Without("results", "queue", "runs", "checkpoints")
		read := obj(rest.Get("read"))
		reader := obj(rest.Get("reader"))
		if truth(read.Get("pending")) {
			rest.Del("read")
		}
		_, hasMessages := reader.Get("messages").([]any)
		if hasMessages {
			rest.Del("reader")
		}
		if len(rest.Keys()) > 0 {
			out.WriteString(section("state", rest, ""))
		}
		if truth(read.Get("pending")) {
			out.WriteString(section("read", read.Without("pending"), ""))
			p := obj(read.Get("pending"))
			for _, id := range p.Keys() {
				out.WriteString(section("read-pending", New("id", id, "token", p.Get(id)), ""))
			}
		}
		if hasMessages {
			out.WriteString(section("reader", reader.Without("messages"), ""))
			for _, source := range arr(reader.Get("messages")) {
				out.WriteString(section("reader-source", source, ""))
			}
		}
		for _, run := range obj(state.Get("runs")).Values() {
			out.WriteString(section("run", run, ""))
		}
		checkpoints := obj(state.Get("checkpoints"))
		for _, id := range checkpoints.Keys() {
			out.WriteString(section("checkpoint", New("id", id).Merge(obj(checkpoints.Get(id))), ""))
		}
		for _, v := range obj(state.Get("queue")).Values() {
			row := obj(v)
			info := row.Without("content")
			var pending *Object
			if s, ok := row.Get("content").(string); ok {
				v, e := Decode([]byte(s))
				if e != nil {
					return "", e
				}
				pending = obj(v)
				if pending == nil {
					return "", fmt.Errorf("Invalid queued content")
				}
				if pending.Has("version") {
					info.Set("version", pending.Get("version"))
				}
			}
			out.WriteString(section("queued", info, ""))
			for _, p := range arr(pending.Get("parts")) {
				part := obj(p)
				descriptor, body := partBody(part)
				out.WriteString(section("queued-part", descriptor, body))
			}
		}
		results := obj(state.Get("results"))
		for _, id := range results.Keys() {
			r := obj(results.Get(id))
			out.WriteString(section("result", r.Without("content").Merge(New("id", id)), str(r.Get("content"))))
		}
	}
	if chat.Has("note") {
		out.WriteString(section("note", New(), str(chat.Get("note"))))
	}
	actions := func(items *Object) error {
		for _, id := range items.Keys() {
			s, e := SerializeAction(id, obj(items.Get(id)))
			if e != nil {
				return e
			}
			out.WriteString(s)
		}
		return nil
	}
	if e := actions(obj(chat.Get("actions"))); e != nil {
		return "", e
	}
	seen := map[float64]bool{}
	for _, v := range arr(chat.Get("messages")) {
		message := obj(v)
		if e := validateMessage(message, str(m.Get("id"))); e != nil {
			return "", e
		}
		id := num(message.Get("id"))
		if seen[id] {
			return "", fmt.Errorf("Duplicate chat message ID")
		}
		seen[id] = true
		content := obj(message.Get("content"))
		parts := arr(content.Get("parts"))
		simple := len(parts) == 1 && obj(parts[0]).Get("type") == "text" && len(obj(parts[0]).Keys()) == 2
		info := message.Without("content", "session_id", "compact", "actions", "state")
		s, e := iso(message.Get("created_at"))
		if e != nil {
			return "", e
		}
		info.Set("created_at", s)
		for _, key := range []string{"finalized_at", "reaction_created_at"} {
			if value := info.Get(key); validTime(value) {
				info.Set(key, float64(time.UnixMilli(int64(num(value))).Truncate(time.Second).UnixMilli()))
			}
		}
		if message.Get("state") != "final" {
			info.Set("state", message.Get("state"))
		}
		if content.Get("version") != float64(1) {
			info.Set("version", content.Get("version"))
		}
		if !simple {
			info.Set("simple", false)
		}
		body := ""
		if simple {
			body = str(obj(parts[0]).Get("text"))
		}
		out.WriteString(section("message", info, body))
		if !simple {
			for _, v := range parts {
				part := obj(v)
				if e := validatePart(part); e != nil {
					return "", e
				}
				descriptor, body := partBody(part)
				out.WriteString(section("part", descriptor, body))
			}
		}
		if compact := obj(message.Get("compact")); compact != nil {
			out.WriteString(section("compacted", compact.Without("segments"), ""))
			for _, v := range arr(compact.Get("segments")) {
				seg := obj(v)
				out.WriteString(section("segment", New("type", seg.Get("type")), str(seg.Get("text"))))
			}
		}
		if e := actions(obj(message.Get("actions"))); e != nil {
			return "", e
		}
		out.WriteString("<!-- clara:end-message -->\n")
	}
	return out.String(), nil
}
func partBody(part *Object) (*Object, string) {
	d := part.Copy()
	field := proseField(part)
	body := str(d.Get(field))
	if field != "" {
		d.Del(field)
	}
	return d, body
}
func proseField(p *Object) string {
	switch p.Get("type") {
	case "text", "external_context":
		return "text"
	case "tool_result":
		return "result"
	}
	return ""
}

func parsePart(info *Object, body string) (*Object, error) {
	part := info.Copy()
	if field := proseField(part); field != "" {
		part.Set(field, body)
	}
	return part, validatePart(part)
}

func Parse(text string) (*Object, error) {
	blocks, e := Blocks(text)
	if e != nil {
		return nil, e
	}
	first := obj(blocks[0])
	if first.Get("kind") != "chat" {
		return nil, fmt.Errorf("Missing chat metadata")
	}
	if truth(first.Get("body")) {
		return nil, fmt.Errorf("Unexpected prose in chat metadata; use a note or message block")
	}
	m, e := metadata(obj(first.Get("metadata")))
	if e != nil {
		return nil, e
	}
	chat := New("metadata", m, "messages", []any{})
	seen := map[float64]bool{}
	var message, compact, queuedRow, queuedContent *Object
	finishQueued := func() {
		if queuedRow != nil {
			queuedRow.Set("content", string(Encode(queuedContent)))
		}
		queuedRow, queuedContent = nil, nil
	}
	simpleMessage, ended := false, false
	for _, v := range blocks[1:] {
		b := obj(v)
		kind, body := str(b.Get("kind")), str(b.Get("body"))
		info := obj(b.Get("metadata"))
		fail := func(detail string) (*Object, error) {
			return nil, fmt.Errorf("Invalid %s at line %.0f: %s", kind, num(b.Get("line")), detail)
		}
		if kind != "queued-part" {
			finishQueued()
		}
		switch kind {
		case "message":
			if message != nil {
				return fail("previous message has no end boundary")
			}
			version, state := info.Get("version"), info.Get("state")
			if !info.Has("version") {
				version = float64(1)
			}
			if !info.Has("state") {
				state = "final"
			}
			simple := any(true)
			if info.Has("simple") {
				simple = info.Get("simple")
			}
			s, ok := simple.(bool)
			if !ok || (!s && body != "") {
				return fail("invalid message body layout")
			}
			simpleMessage = s
			message = info.Without("version", "simple", "state")
			ts, e := timestamp(message.Get("created_at"))
			if e != nil {
				return nil, e
			}
			message.Set("created_at", ts)
			message.Set("state", state)
			message.Set("session_id", m.Get("id"))
			parts := []any{}
			if s {
				parts = append(parts, New("type", "text", "text", body))
			}
			message.Set("content", New("version", version, "parts", parts))
			if e := validateMessage(message, str(m.Get("id"))); e != nil {
				return nil, e
			}
			id := num(message.Get("id"))
			if seen[id] {
				return fail("duplicate message ID")
			}
			seen[id] = true
			chat.Set("messages", append(arr(chat.Get("messages")), message))
			compact = nil
			ended = true
		case "end-message":
			if message == nil {
				return fail("no open message")
			}
			message = nil
			compact = nil
		case "part":
			if message == nil || compact != nil || simpleMessage {
				return fail("part outside multipart message content")
			}
			part, e := parsePart(info, body)
			if e != nil {
				return nil, e
			}
			c := obj(message.Get("content"))
			c.Set("parts", append(arr(c.Get("parts")), part))
		case "compacted":
			if message == nil || compact != nil || body != "" {
				return fail("unexpected compaction")
			}
			compact = info.Copy().Merge(New("segments", []any{}))
			if compact.Get("messageId") != message.Get("id") {
				return fail("compaction message ID mismatch")
			}
			message.Set("compact", compact)
		case "segment":
			if compact == nil || (info.Get("type") != "text" && info.Get("type") != "marker") {
				return fail("invalid compact segment")
			}
			compact.Set("segments", append(arr(compact.Get("segments")), New("type", info.Get("type"), "text", body)))
		case "queued":
			if message != nil || ended || body != "" || !safeInt(info.Get("id")) {
				return fail("invalid queued input")
			}
			row := info.Without("version")
			if info.Has("version") {
				ver := info.Get("version")
				if ver != float64(1) && ver != float64(2) && ver != float64(3) {
					return fail("invalid pending content version")
				}
				queuedRow = row
				queuedContent = New("version", ver, "parts", []any{})
			}
			q := chat.Ensure("state").Ensure("queue")
			id := jsonvalue.String(info.Get("id"))
			if truth(q.Get(id)) {
				return fail("duplicate queued input")
			}
			q.Set(id, row)
		case "queued-part":
			if queuedRow == nil {
				return fail("pending content without its queue record")
			}
			part, e := parsePart(info, body)
			if e != nil {
				return nil, e
			}
			queuedContent.Set("parts", append(arr(queuedContent.Get("parts")), normalizeParts([]any{part})...))
		case "action":
			var target *Object
			if message != nil {
				target = message.Ensure("actions")
			} else {
				target = chat.Ensure("actions")
			}
			id := jsonvalue.String(info.Get("id"))
			if truth(target.Get(id)) {
				return fail("duplicate action ID")
			}
			action, e := ParseAction(info, body)
			if e != nil {
				return fail("invalid action record")
			}
			target.Set(id, action)
		case "read", "read-pending", "reader", "reader-source", "run", "checkpoint":
			if message != nil || ended || body != "" {
				return fail("unexpected runtime state block")
			}
			state := chat.Ensure("state")
			switch kind {
			case "read":
				if truth(state.Get("read")) {
					return fail("duplicate reading state")
				}
				state.Set("read", info.Copy().Merge(New("pending", New())))
			case "read-pending":
				read := obj(state.Get("read"))
				pending := obj(read.Get("pending"))
				id := str(info.Get("id"))
				if read == nil || !isString(info.Get("id")) || truth(pending.Get(id)) {
					return fail("invalid pending read receipt")
				}
				pending.Set(id, info.Get("token"))
			case "reader":
				if truth(state.Get("reader")) {
					return fail("duplicate bookmark")
				}
				state.Set("reader", info.Copy().Merge(New("messages", []any{})))
			case "reader-source":
				reader := obj(state.Get("reader"))
				if reader == nil {
					return fail("source outside bookmark")
				}
				reader.Set("messages", append(arr(reader.Get("messages")), info))
			default:
				if !isString(info.Get("id")) {
					return fail("missing runtime record ID")
				}
				key := "checkpoints"
				if kind == "run" {
					key = "runs"
				}
				records := state.Ensure(key)
				id := str(info.Get("id"))
				if truth(records.Get(id)) {
					return fail("duplicate runtime record ID")
				}
				if kind == "run" {
					records.Set(id, info)
				} else {
					records.Set(id, info.Without("id"))
				}
			}
		default:
			if message != nil || ended {
				return fail("chat state must precede messages")
			}
			if kind == "result" && isString(info.Get("id")) {
				results := chat.Ensure("state").Ensure("results")
				id := str(info.Get("id"))
				if truth(results.Get(id)) {
					return fail("duplicate result")
				}
				results.Set(id, info.Copy().Merge(New("content", body)))
			} else if kind == "state" && !chat.Has("state") && body == "" {
				chat.Set("state", info)
			} else if kind == "note" && !chat.Has("note") {
				chat.Set("note", body)
			} else {
				return fail("unknown or repeated section")
			}
		}
	}
	finishQueued()
	if message != nil {
		return nil, fmt.Errorf("Message %.0f has no end boundary", num(message.Get("id")))
	}
	return chat, nil
}

func Selected(text string, id float64) (string, error) {
	m, e := ParseMetadata(text)
	if e != nil {
		return "", e
	}
	all := blockHeaders(text)
	type messageHeader struct {
		blockHeader
		contentStart int
	}
	headers := []messageHeader{}
	for _, h := range all {
		if h.kind != "message" {
			continue
		}
		n := strings.IndexByte(text[h.end:], '\n')
		if n >= 0 {
			headers = append(headers, messageHeader{h, h.end + n + 1})
		}
	}
	for i, h := range headers {
		v, e := Decode([]byte(text[h.end : h.contentStart-1]))
		if e != nil || obj(v).Get("id") != id {
			continue
		}
		var boundary *blockHeader
		for j := range all {
			candidate := &all[j]
			if candidate.start >= h.contentStart && candidate.kind == "end-message" {
				boundary = candidate
				break
			}
		}
		end := len(text)
		if i+1 < len(headers) {
			end = headers[i+1].start
		}
		if boundary == nil || boundary.start >= end {
			return "", fmt.Errorf("Message %.0f is incomplete", id)
		}
		head, e := Serialize(New("metadata", m, "messages", []any{}))
		if e != nil {
			return "", e
		}
		selected := head + text[h.start:boundary.end]
		if _, e = Parse(selected); e != nil {
			return "", e
		}
		return selected, nil
	}
	return "", fmt.Errorf("Message not found; read raw pages to inspect damaged metadata")
}

// JavaScript multiline anchors also recognize CR, U+2028 and U+2029.
func lineStart(text string, index int) bool {
	return index == 0 || text[index-1] == '\n' || text[index-1] == '\r' || (index >= 3 && (text[index-3:index] == "\u2028" || text[index-3:index] == "\u2029"))
}
func escapeBody(body string, remove bool) string {
	var output strings.Builder
	cursor, scan := 0, 0
	for scan < len(body) {
		n := strings.Index(body[scan:], "<!-- clara:")
		if n < 0 {
			break
		}
		index := scan + n
		start := index
		for start > 0 && body[start-1] == '\\' {
			start--
		}
		scan = index + len("<!-- clara:")
		if !lineStart(body, start) {
			continue
		}
		if remove {
			if start < index {
				output.WriteString(body[cursor:start])
				cursor = start + 1
			}
		} else {
			output.WriteString(body[cursor:start])
			output.WriteByte('\\')
			cursor = start
		}
	}
	if cursor == 0 && output.Len() == 0 {
		return body
	}
	output.WriteString(body[cursor:])
	return output.String()
}

type blockHeader struct {
	start, end int
	kind       string
}

func blockHeaders(text string) []blockHeader {
	out := []blockHeader{}
	scan := 0
	for scan < len(text) {
		n := strings.Index(text[scan:], "<!-- clara:")
		if n < 0 {
			break
		}
		start := scan + n
		scan = start + len("<!-- clara:")
		if !lineStart(text, start) {
			continue
		}
		end := scan
		for end < len(text) && ((text[end] >= 'a' && text[end] <= 'z') || text[end] == '-') {
			end++
		}
		if end == scan || !strings.HasPrefix(text[end:], " -->\n") {
			continue
		}
		out = append(out, blockHeader{start, end + len(" -->\n"), text[scan:end]})
		scan = end + len(" -->\n")
	}
	return out
}
