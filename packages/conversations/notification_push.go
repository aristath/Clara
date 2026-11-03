package conversations

import (
	"errors"
	"math"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"

	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
)

var installationID = regexp.MustCompile(`^[a-zA-Z0-9_-]{16,128}$`)
var firebaseID = regexp.MustCompile(`^[a-zA-Z0-9_-]{10,200}$`)

// Unknown or damaged entries are preserved in place and excluded from delivery.
func pushSubscription(value any) *Object {
	row := obj(value)
	if row == nil || !isString(row.Get("id")) || !isString(row.Get("fid")) || !isString(row.Get("binding")) || (row.Get("platform") != "web" && row.Get("platform") != "android") {
		return nil
	}
	row = row.Copy()
	for _, key := range []string{"afterId", "failures", "retryAt", "deviceId", "expiresAt"} {
		if !row.Has(key) && (key == "deviceId" || key == "expiresAt") {
			continue
		}
		if value := row.Get(key); !(isNumber(value) || (isString(value) && j.Trim(str(value)) != "")) {
			return nil
		}
		v := j.Number(row.Get(key))
		if !row.Has(key) || !safeInt(v) || ((key == "afterId" || key == "failures" || key == "retryAt") && num(v) < 0) {
			return nil
		}
		row.Set(key, v)
	}
	return row
}
func (a *autonomyRequest) pushRead(directory string) ([]any, error) {
	if err := a.directory(directory); err != nil {
		return nil, stateStorage(err)
	}
	path := filepath.Join(directory, "push.json")
	data, err := storage.ReadRegularFile(path)
	files := obj(a.guard.Get("files"))
	if os.IsNotExist(err) && !files.Has(path) {
		return []any{}, nil
	}
	if err != nil {
		return nil, stateStorage(err)
	}
	hash := autonomyHash(string(data))
	if files.Get(path) != hash {
		if err = storage.ConfirmPublication(path); err != nil {
			return nil, stateStorage(err)
		}
		files.Set(path, hash)
	}
	value, err := Decode(data)
	rows, ok := value.([]any)
	if err != nil || !ok {
		return nil, stateStorage(errors.New("Push subscriptions need repair; the saved file has been preserved"))
	}
	return rows, nil
}
func (a *autonomyRequest) pushSave(directory string, rows []any) error {
	if err := a.directory(directory); err != nil {
		return stateStorage(err)
	}
	if err := storage.MkdirAllDurable(directory, 0700, (*os.File).Sync); err != nil {
		return stateStorage(err)
	}
	if err := a.directory(directory); err != nil {
		return stateStorage(err)
	}
	path := filepath.Join(directory, "push.json")
	data := append(Encode(rows), '\n')
	published, err := storage.WriteFile(path, data, false)
	if published {
		a.retry = true
		obj(a.guard.Get("files")).Set(path, true)
	}
	if err == nil {
		obj(a.guard.Get("files")).Set(path, autonomyHash(string(data)))
	}
	return stateStorage(err)
}
func pushActive(row, request *Object) bool {
	if row == nil {
		return false
	}
	at := request.Get("now")
	if request.Has("activeAt") {
		at = request.Get("activeAt")
	}
	if row.Has("expiresAt") && num(row.Get("expiresAt")) <= num(at) {
		return false
	}
	if row.Has("deviceId") {
		for _, value := range arr(request.Get("devices")) {
			device := obj(value)
			if strictEqual(device.Get("id"), row.Get("deviceId")) {
				return !truth(device.Get("revoked")) && device.Get("user") == request.Get("userId") && isString(device.Get("secret")) && str(device.Get("secret")) != "" && autonomyHash(str(device.Get("secret"))) == row.Get("binding")
			}
		}
		return false
	}
	return true
}
func pushProblem(status int, message string) (any, error) {
	return New("problem", message, "status", status), nil
}
func notificationBinding(q *Object) *Object {
	device := obj(q.Get("device"))
	if isString(device.Get("secret")) && str(device.Get("secret")) != "" {
		return New("binding", autonomyHash(str(device.Get("secret"))), "deviceId", device.Get("id"))
	}
	cookie := str(q.Get("cookie"))
	if cookie == "" {
		return New("problem", "Sign in to enable notifications", "status", 401)
	}
	parts := strings.Split(cookie, ".")
	var expiry any
	if len(parts) > 1 {
		expiry = parts[1]
	}
	return New("binding", autonomyHash(cookie), "expiresAt", j.Number(expiry))
}
func (a *autonomyRequest) pushRegister(directory string, rows []any) (any, error) {
	input := obj(a.q.Get("input"))
	if !installationID.MatchString(str(input.Get("id"))) {
		return pushProblem(400, "Invalid installation ID")
	}
	if !firebaseID.MatchString(str(input.Get("fid"))) {
		return pushProblem(400, "Invalid Firebase installation ID")
	}
	platform := input.Get("platform")
	if platform != "web" && platform != "android" {
		return pushProblem(400, "Invalid notification platform")
	}
	if platform == "web" && input.Get("userId") != a.q.Get("userId") {
		return pushProblem(409, "The signed-in profile changed. Enable notifications again.")
	}
	binding := notificationBinding(a.q)
	if binding.Has("problem") {
		return binding, nil
	}
	if platform == "android" && !truth(binding.Get("deviceId")) {
		return pushProblem(403, "Pair Android before enabling notifications")
	}
	id, fid := autonomyHash(str(input.Get("id"))), input.Get("fid")
	var after any
	for _, value := range rows {
		row := pushSubscription(value)
		if row != nil && row.Get("id") == id && row.Get("binding") == binding.Get("binding") {
			after = row.Get("afterId")
			break
		}
	}
	if after == nil {
		history, err := a.stateRead(str(a.q.Get("chatDirectory")), notificationsID)
		if err != nil {
			return nil, err
		}
		after = float64(0)
		for _, value := range arr(obj(history.Get("chat")).Get("messages")) {
			message := obj(value)
			if message.Get("state") == "final" {
				after = math.Max(num(after), num(message.Get("id")))
			}
		}
	}
	// Remove previous profile owners before publishing the current owner. A failed
	// transfer remains retryable; it never enables delivery for two profiles.
	for _, value := range arr(a.q.Get("profiles")) {
		other := str(value)
		if other == directory {
			continue
		}
		previous, err := a.pushRead(other)
		if err != nil {
			return nil, err
		}
		kept := []any{}
		for _, value := range previous {
			row := obj(value)
			if row.Get("id") != id && row.Get("fid") != fid {
				kept = append(kept, value)
			}
		}
		if len(kept) != len(previous) {
			if err = a.pushSave(other, kept); err != nil {
				return nil, err
			}
		}
	}
	subscription := New("id", id, "fid", fid, "platform", platform).Merge(binding)
	subscription.Merge(New("afterId", after, "failures", 0, "retryAt", 0))
	next := []any{}
	for _, value := range rows {
		row := obj(value)
		if row.Get("id") != id && row.Get("fid") != fid {
			next = append(next, value)
		}
	}
	next = append(next, subscription)
	return subscription, a.pushSave(directory, next)
}
func (a *autonomyRequest) push() (any, error) {
	directory, command := str(a.q.Get("directory")), str(a.q.Get("command"))
	if command == "binding" {
		return notificationBinding(a.q), nil
	}
	rows, err := a.pushRead(directory)
	if err != nil {
		return nil, err
	}
	switch command {
	case "subscriptions":
		out := []any{}
		for _, value := range rows {
			if row := pushSubscription(value); row != nil {
				out = append(out, row)
			}
		}
		return out, nil
	case "register":
		return a.pushRegister(directory, rows)
	case "remove":
		kept := []any{}
		id := autonomyHash(str(a.q.Get("id")))
		binding := a.q.Get("binding")
		if truth(a.q.Get("logout")) {
			binding = autonomyHash(str(a.q.Get("cookie")))
		}
		for _, value := range rows {
			row := obj(value)
			if row.Get("binding") != binding || (!truth(a.q.Get("logout")) && row.Get("id") != id) {
				kept = append(kept, value)
			}
		}
		if len(kept) == len(rows) {
			return nil, nil
		}
		return nil, a.pushSave(directory, kept)
	case "status":
		for _, value := range rows {
			row := pushSubscription(value)
			if row != nil && row.Get("id") == a.q.Get("id") && row.Get("binding") == a.q.Get("binding") && (!truth(a.q.Get("expectedBinding")) || row.Get("binding") == a.q.Get("expectedBinding")) {
				return pushActive(row, a.q), nil
			}
		}
		return false, nil
	case "pending":
		messages, err := a.notificationMessages(str(a.q.Get("chatDirectory")))
		if err != nil {
			return nil, err
		}
		sort.SliceStable(messages, func(i, k int) bool { return num(obj(messages[i]).Get("id")) < num(obj(messages[k]).Get("id")) })
		out, damaged := []any{}, 0
		for _, value := range rows {
			row := pushSubscription(value)
			if row == nil {
				damaged++
				continue
			}
			if num(row.Get("retryAt")) > num(a.q.Get("now")) {
				continue
			}
			ids := []any{}
			for _, message := range messages {
				if id := obj(message).Get("id"); num(id) > num(row.Get("afterId")) {
					ids = append(ids, id)
				}
			}
			if len(ids) > 0 {
				out = append(out, New("subscription", row, "messageIds", ids))
			}
		}
		return New("deliveries", out, "damaged", damaged), nil
	case "next", "settle":
		expected := pushSubscription(a.q.Get("subscription"))
		messageID := num(a.q.Get("messageId"))
		for i, value := range rows {
			raw := obj(value)
			if expected == nil || raw.Get("id") != expected.Get("id") || raw.Get("fid") != expected.Get("fid") || raw.Get("binding") != expected.Get("binding") {
				continue
			}
			row := pushSubscription(value)
			if row == nil {
				if command == "settle" {
					return nil, stateStorage(errors.New("Push result retained; its subscription needs repair"))
				}
				return nil, nil
			}
			if num(row.Get("afterId")) >= messageID {
				continue
			}
			if command == "next" {
				if num(row.Get("retryAt")) > num(a.q.Get("now")) {
					return nil, nil
				}
				if pushActive(row, a.q) {
					return row, nil
				}
				return nil, a.pushSave(directory, append(rows[:i:i], rows[i+1:]...))
			}

			// A failure replay must not increment twice or overwrite a renewal. An
			// accepted send advances this installation's cursor even if it renewed.
			if a.q.Has("code") {
				for _, key := range []string{"afterId", "failures", "retryAt", "platform", "deviceId", "expiresAt"} {
					if !j.DeepEqual(row.Get(key), expected.Get(key)) {
						return nil, nil
					}
				}
			}
			code := str(a.q.Get("code"))
			switch code {
			case "messaging/registration-token-not-registered", "messaging/invalid-registration-token", "messaging/installation-not-registered":
				rows = append(rows[:i:i], rows[i+1:]...)
			default:
				if !a.q.Has("code") {
					row.Set("afterId", math.Max(num(row.Get("afterId")), messageID))
					row.Set("failures", 0)
					row.Set("retryAt", 0)
					row.Del("lastError")
				} else {
					failures := num(row.Get("failures"))
					row.Set("failures", math.Min(9007199254740991, failures+1))
					row.Set("retryAt", num(a.q.Get("now"))+math.Min(900000, 15000*math.Pow(2, math.Min(failures, 6))))
					row.Set("lastError", code)
				}
				rows[i] = row
			}
			return nil, a.pushSave(directory, rows)
		}
		return nil, nil
	}
	return nil, errors.New("Unknown notification operation")
}
