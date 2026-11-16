package identity

import (
	"errors"
	j "github.com/aristath/go-storage/jsonvalue"
	"os"
	"syscall"
)

// RunPresence is shared by the application owner and the existing wire entry.
func RunPresence(q *j.Object) *j.Object {
	reply := j.New()
	mutation := q.Get("op") == "write" || q.Get("op") == "prepare-write"
	var err error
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
	return reply
}
