package todos

import (
	"encoding/base64"
	"errors"
	"fmt"
	"regexp"
	"sort"
	"strings"

	"golang.org/x/text/cases"
	"golang.org/x/text/language"
)

var queryTokens = regexp.MustCompile(`[\p{L}\p{N}]+`)

type cursorPosition struct {
	Done      any `json:"done"`
	SortOrder any `json:"sortOrder"`
	ID        any `json:"id"`
}

type pageCursor struct {
	Signature string         `json:"signature"`
	After     cursorPosition `json:"after"`
}

func lower(s string) string { return cases.Lower(language.Und).String(s) }
func joined(v []any) string {
	parts := []string{}
	for _, x := range v {
		switch x := x.(type) {
		case string:
			parts = append(parts, x)
		case float64:
			parts = append(parts, jsonText(x))
		default:
			parts = append(parts, "")
		}
	}
	return strings.Join(parts, " ")
}

// Keyword search for tools/calendar is distinct from the UI's literal search.
func keywordMatcher(query string) func(Object) bool {
	needles := queryTokens.FindAllString(lower(query), -1)
	return func(item Object) bool {
		if len(needles) == 0 {
			return true
		}
		status := "active"
		if item["archivedAt"] != nil {
			status = "archived"
		}
		haystack := lower(strings.Join([]string{text(item["title"]), text(item["description"]), text(item["priority"]), joined(array(item["tags"])), joined(array(item["dependencyIds"])), jsonText(item["metadata"]), jsonText(item["dueAt"]), jsonText(item["recurrence"]), status}, " "))
		for _, needle := range needles {
			if !strings.Contains(haystack, needle) {
				return false
			}
		}
		return true
	}
}
func displayMatches(item Object, needle string) bool {
	if needle == "" {
		return true
	}
	date, clock := "", ""
	if due := object(item["dueAt"]); due != nil {
		date = fmt.Sprintf("%v-%02v-%02v", due["year"], due["month"], due["day"])
		_, hour := due["hour"]
		_, minute := due["minute"]
		if hour || minute {
			clock = fmt.Sprintf("%02v:%02v", number(due["hour"]), number(due["minute"]))
		}
	}
	return strings.Contains(lower(strings.Join([]string{text(item["title"]), text(item["description"]), joined(array(item["tags"])), date, clock}, " ")), needle)
}
func queryMatcher(options Object) func(Object) bool {
	done, hasDone := options["done"]
	displayNeedle := lower(trim(text(options["displayQuery"])))
	keyword := keywordMatcher(trim(text(options["query"])))
	return func(item Object) bool {
		return (!hasDone || item["done"] == done) && displayMatches(item, displayNeedle) && keyword(item)
	}
}
func compare(a, b Object) int {
	av, bv := 0, 0
	if a["done"] == true {
		av = 1
	}
	if b["done"] == true {
		bv = 1
	}
	if av != bv {
		return av - bv
	}
	for _, k := range []string{"sortOrder", "id"} {
		if number(a[k]) < number(b[k]) {
			return -1
		}
		if number(a[k]) > number(b[k]) {
			return 1
		}
	}
	return 0
}

// insertBounded keeps the first limit records in stable order without sorting
// the whole retained list again. Equal records stay in their arrival order.
func insertBounded(items []any, item Object, limit int, compare func(Object, Object) int) []any {
	i := sort.Search(len(items), func(i int) bool { return compare(object(items[i]), item) > 0 })
	if i >= limit {
		return items
	}
	if len(items) < limit {
		items = append(items, nil)
	}
	copy(items[i+1:], items[i:len(items)-1])
	items[i] = item
	return items
}

func publicItem(r Object) Object {
	r = copyObject(r)
	delete(r, "revision")
	delete(r, "successorId")
	delete(r, "dependentIds")
	return r
}
func archivedFilter(options Object) any {
	if options["archived"] == nil {
		return false
	}
	return options["archived"]
}
func (s *store) query(options Object, warnings bool) (Object, error) {
	matches := queryMatcher(options)
	items := []any{}
	messages := []any{}
	var onError func(string)
	if warnings {
		onError = func(w string) { messages = append(messages, w) }
	}
	err := s.files.iterate(archivedFilter(options), onError, func(item Object) {
		if matches(item) {
			items = append(items, publicItem(item))
		}
	})
	if err != nil {
		return nil, err
	}
	sort.SliceStable(items, func(i, j int) bool { return compare(object(items[i]), object(items[j])) < 0 })
	return Object{"items": items, "warnings": messages}, nil
}
func (s *store) page(options Object) (Object, error) {
	limit := float64(100)
	if options["limit"] != nil {
		limit = number(options["limit"])
		if !integer(options["limit"]) {
			return nil, errors.New("limit must be between 1 and 500")
		}
	}
	if limit < 1 || limit > 500 {
		return nil, errors.New("limit must be between 1 and 500")
	}
	signature := jsonText([]any{trim(text(options["query"])), options["done"], archivedFilter(options), trim(text(options["displayQuery"]))})
	var after Object
	if truthy(options["cursor"]) {
		b, err := base64.RawURLEncoding.DecodeString(strings.TrimRight(text(options["cursor"]), "="))
		var cursor Object
		if err == nil {
			err = decode(b, &cursor)
		}
		after = object(cursor["after"])
		if err != nil || cursor["signature"] != signature || after == nil || !isBool(after["done"]) || !finite(after["sortOrder"]) || !integer(after["id"]) {
			return nil, errors.New("Invalid todo cursor for these filters")
		}
	}
	best := []any{}
	warnings := []any{}
	matches := queryMatcher(options)
	err := s.files.iterate(archivedFilter(options), func(w string) {
		if len(warnings) < 20 {
			warnings = append(warnings, w)
		}
	}, func(r Object) {
		if matches(r) && (after == nil || compare(r, after) > 0) {
			best = insertBounded(best, r, int(limit)+1, compare)
		}
	})
	if err != nil {
		return nil, err
	}
	more := len(best) > int(limit)
	if more {
		best = best[:len(best)-1]
	}
	var cursor any
	if more && len(best) > 0 {
		last := object(best[len(best)-1])
		cursor = base64.RawURLEncoding.EncodeToString([]byte(jsonText(pageCursor{
			Signature: signature,
			After:     cursorPosition{last["done"], last["sortOrder"], last["id"]},
		})))
	}
	for i, r := range best {
		best[i] = publicItem(object(r))
	}
	return Object{"items": best, "nextCursor": cursor, "warnings": warnings}, nil
}
