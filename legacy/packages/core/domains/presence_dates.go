package domains

import (
	"math"
	"regexp"
	"sort"
	"strings"
	"time"
	"unicode"

	calendar "github.com/aristath/go-calendar"
	j "github.com/aristath/go-storage/jsonvalue"
	workspace "github.com/aristath/go-workspace-files"
	"github.com/dop251/goja"
)

var presenceISODate = regexp.MustCompile(`^[+-]?\d{4,6}-(\d{2})(?:-(\d{2}))?(?:[Tt ]|$)`)

func presenceDateText(value string) (string, bool) {
	// V8 accepts whitespace around legacy dates, case-insensitive ISO markers,
	// and rejects zero month/day or an incomplete ISO timezone offset. Normalize
	// those boundaries before using the existing VM's permissive date parser.
	value = strings.Map(func(r rune) rune {
		if unicode.IsSpace(r) || r == '\ufeff' {
			return ' '
		}
		return r
	}, value)
	if parts := presenceISODate.FindStringSubmatch(strings.TrimSpace(value)); len(parts) > 0 {
		if parts[1] == "00" || parts[2] == "00" {
			return "", false
		}
		value = strings.ReplaceAll(value, "t", "T")
		if strings.HasSuffix(value, "z") {
			value = strings.TrimSuffix(value, "z") + "Z"
		}
		if at := strings.IndexByte(value, 'T'); at >= 0 {
			tail := value[at+1:]
			if len(tail) >= 3 && (tail[len(tail)-3] == '+' || tail[len(tail)-3] == '-') {
				return "", false
			}
		}
	}
	return value, true
}

// Legacy presence records retain their accepted JavaScript date spellings and
// locale order. The existing Go-hosted VM supplies Date.parse, without a Node
// callback or a second timestamp parser in the identity store.
func resolvePresenceDates(dates []any, previous *j.Object) (*j.Object, error) {
	keys := previous.Keys()
	seen := map[string]bool{}
	for _, key := range keys {
		seen[key] = true
	}
	for _, value := range dates {
		key := stringValue(value)
		if !seen[key] {
			keys = append(keys, key)
			seen[key] = true
		}
	}
	order, err := workspace.NewLocaleOrder()
	if err != nil {
		return nil, err
	}
	defer order.Close()
	sort.SliceStable(keys, func(a, b int) bool { return order.CompareString(keys[a], keys[b]) < 0 })
	vm := goja.New()
	parse, _ := goja.AssertFunction(vm.Get("Date").ToObject(vm).Get("parse"))
	result := j.New()
	rank := float64(0)
	for i, key := range keys {
		if i > 0 && order.CompareString(keys[i-1], key) != 0 {
			rank++
		}
		at := objectValue(previous.Get(key)).Get("at")
		if at == nil {
			at = math.NaN()
			if text, valid := presenceDateText(key); valid {
				value, _ := parse(goja.Undefined(), vm.ToValue(text))
				at = value.ToFloat()
				// Date.parse uses the earlier instant in an overlapping local
				// clock hour and shifts gaps forward. Reuse the calendar owner's
				// existing policy rather than Go's implicit time.Date choice.
				var date calendar.Date
				if !math.IsNaN(at.(float64)) && date.UnmarshalJSON(j.Encode(text)) == nil && date.Zone == "" && date.Hour != nil {
					local := time.UnixMilli(int64(at.(float64))).In(time.Local)
					// Calendar's slash dates are day-first; only apply its clock
					// policy when both parsers identify the same civil date.
					if date.Year != nil && date.Month != nil && date.Day != nil && *date.Year == local.Year() && *date.Month == int(local.Month()) && *date.Day == local.Day() {
						if resolved, err := calendar.ResolveLocalTime(local, time.Local); err == nil {
							at = float64(resolved.UnixMilli())
						}
					}
				}
			}
		}
		result.Set(key, j.New("at", at, "order", rank))
	}
	return result, order.Err()
}
