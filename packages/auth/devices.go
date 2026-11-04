package auth

import (
	"errors"
	j "github.com/aristath/go-storage/jsonvalue"
	"sort"
)

func publicDevice(d *j.Object) any {
	if d == nil {
		return nil
	}
	return j.New("id", d.Get("id"), "pubkey", d.Get("pubkey"), "label", d.Get("label"), "user", d.Get("user"), "createdAt", d.Get("created_at"), "lastSeen", d.Get("last_seen"), "revoked", d.Get("revoked") == float64(1))
}
func (s *store) device(op string, q *j.Object) (any, error) {
	record, err := s.load("paired-devices")
	if err != nil {
		return nil, err
	}
	result, changed, err := s.deviceRecord(record, op, q)
	if err == nil && changed {
		err = s.stage("paired-devices", record)
	}
	return result, err
}

// The same edits serve registry APIs and one cohesive mobile authentication plan.
func (s *store) deviceRecord(record *j.Object, op string, q *j.Object) (any, bool, error) {
	rows := record.Get("devices").([]any)
	var found *j.Object
	for _, v := range rows {
		d := object(v)
		if ((op == "getDevice" || op == "revokeDevice" || op == "deviceBinding") && d.Get("id") == q.Get("id")) || ((op != "getDevice" && op != "revokeDevice" && op != "deviceBinding") && d.Get("pubkey") == q.Get("pubkey")) {
			found = d
			break
		}
	}
	changed := false
	var result any
	switch op {
	case "listDevices":
		list := []any{}
		user := text(q.Get("user"))
		for _, v := range rows {
			if user == "" || object(v).Get("user") == user {
				list = append(list, v)
			}
		}
		sort.SliceStable(list, func(i, k int) bool {
			a, b := object(list[i]), object(list[k])
			if a.Get("created_at") == b.Get("created_at") {
				return number(a.Get("id")) < number(b.Get("id"))
			}
			return number(a.Get("created_at")) < number(b.Get("created_at"))
		})
		for i, d := range list {
			list[i] = publicDevice(object(d))
		}
		return list, false, nil
	case "findDeviceByPubkey":
		if found != nil && found.Get("revoked") == float64(0) {
			return publicDevice(found), false, nil
		}
		return nil, false, nil
	case "getDevice":
		return publicDevice(found), false, nil
	case "deviceBinding":
		if found != nil && found.Get("revoked") == float64(0) {
			return object(publicDevice(found)).Merge(j.New("binding", deviceBinding(found))), false, nil
		}
		return nil, false, nil
	case "registerDevice":
		if found == nil {
			result = record.Get("nextId")
			record.Set("nextId", number(result)+1)
			rows = append(rows, j.New("id", result, "pubkey", q.Get("pubkey"), "label", q.Get("label"), "user", q.Get("user"), "token", token(32), "created_at", s.Now, "last_seen", nil, "revoked", 0))
			record.Set("devices", rows)
			changed = true
		}
	case "repairDevice":
		result = found != nil
		if found != nil {
			found.Set("revoked", 0)
			found.Set("label", q.Get("label"))
			found.Set("user", q.Get("user"))
			found.Set("token", token(32))
			changed = true
		}
	case "revokeDevice", "revokeDeviceByPubkey":
		result = found != nil
		if found != nil && found.Get("revoked") != float64(1) {
			found.Set("revoked", 1)
			changed = true
		}
	case "revokeAllDevices":
		count := 0
		for _, v := range rows {
			d := object(v)
			if d.Get("revoked") == float64(0) {
				d.Set("revoked", 1)
				count++
				changed = true
			}
		}
		result = count
	case "touchLastSeen":
		if found != nil && found.Get("last_seen") != s.Now {
			found.Set("last_seen", s.Now)
			changed = true
		}
	default:
		return nil, false, errors.New("Unknown paired-device operation")
	}
	if changed {
		record.Set("revision", number(record.Get("revision"))+1)
	}
	return result, changed, nil
}
