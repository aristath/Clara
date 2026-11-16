package conversations

import (
	"fmt"
	"log"
	"sort"
)

// Run views read the canonical records with the same directory/privacy guards as
// other conversation reads. Corrupt individual chats do not hide healthy runs.
func (a *autonomyRequest) chatRunRecords() (any, error) {
	directory := str(a.q.Get("directory"))
	if err := a.chatDirectories(directory); err != nil {
		return nil, err
	}
	files, err := scanFiles(directory)
	if err != nil {
		return nil, stateStorage(err)
	}
	records := []any{}
	var unavailable error
	for _, value := range files {
		id := str(obj(value).Get("id"))
		if session := str(a.q.Get("sessionId")); session != "" && id != session {
			continue
		}
		if failure := str(obj(value).Get("error")); failure != "" {
			unavailable = fmt.Errorf("Chat %s.md needs repair: %s", id, failure)
			log.Print(unavailable)
			continue
		}
		row, err := a.stateRead(directory, id)
		if err != nil {
			unavailable = err
			log.Printf("Chat %s.md needs repair; its runtime state is unavailable: %v", id, err)
			continue
		}
		if row == nil {
			continue
		}
		chat := obj(row.Get("chat"))
		metadata := obj(chat.Get("metadata"))
		if a.q.Get("includeInternal") != true {
			if internalSession(obj(metadata.Get("meta"))) {
				continue
			}
			locked, err := a.privacyLocked(metadata, str(a.q.Get("userId")), directory, arr(a.q.Get("unlocked")))
			if err != nil {
				return nil, err
			}
			if locked {
				continue
			}
		}
		runs := obj(obj(chat.Get("state")).Get("runs"))
		for _, key := range runs.Keys() {
			record := obj(runs.Get(key))
			if !chatRunRecordValid(record, key, id) {
				unavailable = fmt.Errorf("Chat %s.md has an unreadable run record; its history has been preserved", id)
				log.Print(unavailable)
				continue
			}
			if wanted := str(a.q.Get("id")); wanted != "" && record.Get("id") != wanted {
				continue
			}
			records = append(records, clone(record))
		}
	}
	if str(a.q.Get("id")) != "" && len(records) == 0 && unavailable != nil {
		return nil, stateStorage(unavailable)
	}
	sort.SliceStable(records, func(i, j int) bool {
		left, right := obj(records[i]), obj(records[j])
		if a.q.Get("sequenceOnly") != true && num(left.Get("updatedAt")) != num(right.Get("updatedAt")) {
			return num(left.Get("updatedAt")) > num(right.Get("updatedAt"))
		}
		return num(left.Get("sequenceId")) > num(right.Get("sequenceId"))
	})
	if a.q.Has("limit") {
		records = records[:min(len(records), max(0, int(num(a.q.Get("limit")))))]
	}
	return records, nil
}
