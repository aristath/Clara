package events

import (
	"errors"
	j "github.com/aristath/go-storage/jsonvalue"
	"math"
)

func finite(v any) bool       { n, ok := v.(float64); return ok && !math.IsNaN(n) && !math.IsInf(n, 0) }
func isString(v any) bool     { _, ok := v.(string); return ok }
func nullableTime(v any) bool { return v == nil || finite(v) }

// ValidateReceipt normalizes numeric receipt fields in place, then validates the
// existing flat record format. Stored records retain their permissive rules;
// new events use Normalize's stricter input contract.
func ValidateReceipt(r Object) error {
	for _, key := range []string{"revision", "createdAt", "attempts", "nextAttemptAt", "deliveredAt"} {
		if value, ok := r[key]; ok {
			r[key] = j.Number(value)
		}
	}
	if event := object(r["event"]); event != nil {
		if value, ok := event["occurredAt"]; ok {
			event["occurredAt"] = j.Number(value)
		}
	}
	event := object(r["event"])
	valid := r != nil && integer(r["revision"]) && number(r["revision"]) >= 0 && event != nil && isString(event["id"]) && text(event["id"]) != "" && isString(event["kind"]) && finite(event["occurredAt"]) && object(event["payload"]) != nil && finite(r["createdAt"]) && integer(r["attempts"]) && number(r["attempts"]) >= 0 && finite(r["nextAttemptAt"])
	v, ok := r["lastError"]
	valid = valid && ok && (v == nil || isString(v))
	v, ok = r["deliveredAt"]
	valid = valid && ok && nullableTime(v)
	if !valid {
		return errors.New("Invalid automation outbox record")
	}
	return nil
}
