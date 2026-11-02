package identity

import (
	"encoding/json"
	"errors"
	j "github.com/aristath/go-storage/jsonvalue"
	"os"
	"syscall"
)

// Presence shares identity's process and SOUL owner, not its revision format.
func handlePresence(input []byte, id json.RawMessage) []byte {
	reply := j.New()
	mutation := false
	frame, err := j.Decode(input)
	if err == nil {
		q := frame.(*j.Object).Get("request").(*j.Object)
		mutation = q.Get("op") == "write" || q.Get("op") == "prepare-write"
		if numbers, ok := q.Get("numbers").([]any); ok {
			_, err = j.DecodeSpecialNumbers(q, numbers)
		}
		if err == nil {
			known, _ := q.Get("dates").(*j.Object)
			if known == nil {
				known = j.New()
			}
			dates := &presenceDates{known: known, missing: map[string]bool{}}
			value, pending, e := runPresence(q, dates)
			if len(dates.missing) > 0 {
				missing := []any{}
				for value := range dates.missing {
					missing = append(missing, value)
				}
				reply.Set("dates", missing)
			} else if err = e; err == nil {
				reply.Set("result", value)
			} else if pending {
				reply.Set("retryable", true)
			}
		}
	}
	if err != nil {
		if mutation && !requiresInputChange(err) {
			var path *os.PathError
			var link *os.LinkError
			if errors.As(err, &path) || errors.As(err, &link) {
				reply.Set("retryable", true)
			}
		}
		var syntax presenceSyntax
		if errors.As(err, &syntax) {
			reply.Set("syntax", syntax.raw)
		} else {
			reply.Set("error", err.Error())
			if err.Error() == "Invalid time value" {
				reply.Set("range", true)
			}
			var errno syscall.Errno
			if errors.As(err, &errno) {
				reply.Set("errno", -int(errno))
			}
		}
	}
	output, _ := json.Marshal(map[string]any{"id": id, "reply": map[string]any{"value": json.RawMessage(j.Encode(reply))}})
	return output
}
