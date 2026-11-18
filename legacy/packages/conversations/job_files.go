package conversations

import (
	"crypto/sha256"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strconv"
	"strings"

	storage "github.com/aristath/go-storage"
	"github.com/aristath/go-storage/jsonvalue"
)

// The conversation engine is the single writer for both messages and their actions.
// Standalone work retains its existing one-action Markdown file.
type jobFiles struct {
	root, chats    string
	owners         map[string]string
	known          map[string]*Object
	ids            []string
	active         map[string]bool
	calls          map[string]string
	unreadable     map[string]bool
	unavailable    map[string]jobUnavailable
	failedPaths    []string
	loaded, unsafe bool
	restored       bool
	retained       map[string]*Object
	allocation     float64
	now            float64
}
type jobUnavailable struct{ owner, fingerprint string }

var jobEngines = map[string]*jobFiles{}

func openJobFiles(root string) (*jobFiles, error) {
	root, err := filepath.Abs(root)
	if err != nil {
		return nil, err
	}
	if f := jobEngines[root]; f != nil {
		return f, nil
	}
	f := &jobFiles{root: root, chats: filepath.Join(filepath.Dir(root), "chats"), owners: map[string]string{}, known: map[string]*Object{}, active: map[string]bool{}, calls: map[string]string{}, unreadable: map[string]bool{}, unavailable: map[string]jobUnavailable{}, retained: map[string]*Object{}}
	jobEngines[root] = f
	return f, nil
}
func (f *jobFiles) standalone(id string) (string, error) {
	if !jobIDPattern.MatchString(id) {
		return "", fmt.Errorf("Invalid action ID")
	}
	return filepath.Join(f.root, id+".md"), nil
}
func jobFingerprint(path string) string {
	value, err := Fingerprint(path)
	if err != nil {
		return "missing"
	}
	return value
}
func (f *jobFiles) safety() { f.unsafe = len(f.unavailable) > 0 || len(f.unreadable) > 0 }
func actionMaps(chat *Object) []*Object {
	items := []*Object{obj(chat.Get("actions"))}
	for _, message := range arr(chat.Get("messages")) {
		items = append(items, obj(obj(message).Get("actions")))
	}
	return items
}
func (f *jobFiles) chat(id string) (*Object, error) {
	row, err := Read(f.chats, id)
	if err != nil {
		return nil, &JobStorageError{err}
	}
	if row == nil {
		return nil, nil
	}
	return obj(row.Get("chat")), nil
}
func (f *jobFiles) load() (err error) {
	if f.loaded {
		for _, path := range slices.Clone(f.failedPaths) {
			if failed, ok := f.unavailable[path]; ok && jobFingerprint(path) != failed.fingerprint {
				f.loadOwner(path, failed.owner)
			}
		}
		return nil
	}
	defer func() {
		if err != nil {
			f.unsafe = true
		}
	}()
	if err = realDirectory(f.root); err != nil {
		return err
	}
	if err = realDirectory(f.chats); err != nil {
		return err
	}
	files, err := scanFiles(f.chats)
	if err != nil {
		return err
	}
	entries, err := storage.ReadDir(f.root)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	standalone := []string{}
	for _, entry := range entries {
		// An interrupted atomic write is not an accepted action. Its canonical
		// Markdown file and the host's retained guards remain authoritative.
		if storage.IsTemporaryName(entry.Name()) {
			continue
		}
		if !strings.HasSuffix(entry.Name(), ".md") {
			return jobStorage("Unexpected file in action storage")
		}
		path, e := f.standalone(strings.TrimSuffix(entry.Name(), ".md"))
		if e != nil {
			return e
		}
		standalone = append(standalone, path)
	}
	// Finish discovering paths before updating any indexes. A directory error
	// must leave a clean scan to retry, rather than duplicate its partial state.
	for _, v := range files {
		row := obj(v)
		f.loadOwner(str(row.Get("path")), str(row.Get("id")))
	}
	for _, path := range standalone {
		f.loadOwner(path, "")
	}
	f.loaded = true
	f.safety()
	return nil
}
func (f *jobFiles) ownerEntries(path, owner string) (*Object, error) {
	if owner == "" {
		id := strings.TrimSuffix(filepath.Base(path), ".md")
		action, err := f.readStandalone(id)
		return New(id, action), err
	}
	chat, err := f.chat(owner)
	if err != nil {
		return nil, err
	}
	entries := New()
	for _, items := range actionMaps(chat) {
		for _, id := range items.Keys() {
			if entries.Has(id) {
				return nil, jobStorage("Conflicting action ownership or identity")
			}
			entries.Set(id, items.Get(id))
		}
	}
	return entries, nil
}
func (f *jobFiles) loadOwner(path, owner string) {
	err := func() error {
		entries, err := f.ownerEntries(path, owner)
		if err != nil {
			return err
		}
		calls := map[string]bool{}
		rows := map[string]*Object{}
		for _, id := range entries.Keys() {
			row, err := parseJob(obj(entries.Get(id)).Get("meta"))
			if err != nil {
				return err
			}
			key := str(row.Get("callKey"))
			_, hasOwner := f.owners[id]
			recovering := f.known[id] != nil && !f.known[id].Has("revision") && f.owners[id] == owner && f.known[id].Get("callKey") == key
			if !jobOwnership(row, id, owner) || calls[key] || (hasOwner && !recovering) || (f.calls[key] != "" && !(recovering && f.calls[key] == id)) {
				return jobStorage("Conflicting action ownership or identity")
			}
			calls[key], rows[id] = true, row
		}
		for _, id := range entries.Keys() {
			row := rows[id]
			f.index(id, owner, row)
			delete(f.unreadable, id)
			f.allocation = max(f.allocation, num(row.Get("order")), num(obj(row.Get("event")).Get("id")))
		}
		return nil
	}()
	if err == nil {
		delete(f.unavailable, path)
		f.failedPaths = slices.DeleteFunc(f.failedPaths, func(p string) bool { return p == path })
	} else {
		if _, exists := f.unavailable[path]; !exists {
			f.failedPaths = append(f.failedPaths, path)
		}
		fingerprint := jobFingerprint(path)
		if owner != "" {
			if _, pathErr := Path(f.chats, owner); pathErr != nil {
				// Repairing a duplicate folder entry need not change the canonical
				// file's fingerprint. Recheck that identity on the next recovery pass.
				fingerprint = "unavailable"
			}
		}
		f.unavailable[path] = jobUnavailable{owner, fingerprint}
	}
	f.safety()
}
func (f *jobFiles) index(id, owner string, row *Object) {
	if _, exists := f.owners[id]; !exists {
		f.ids = append(f.ids, id)
	}
	f.owners[id] = owner
	f.remember(row)
	if truth(row.Get("archived")) {
		delete(f.active, id)
	} else {
		f.active[id] = true
	}
	f.calls[str(row.Get("callKey"))] = id
}
func (f *jobFiles) readStandalone(id string) (*Object, error) {
	if err := realDirectory(f.root); err != nil {
		return nil, err
	}
	path, err := f.standalone(id)
	if err != nil {
		return nil, err
	}
	if _, err = Fingerprint(path); err != nil {
		return nil, err
	}
	text, err := readText(path)
	if err != nil {
		return nil, err
	}
	blocks, err := Blocks(text)
	if err != nil {
		return nil, &JobStorageError{err}
	}
	if len(blocks) != 1 || obj(blocks[0]).Get("kind") != "action" {
		return nil, jobStorage("Invalid standalone action")
	}
	b := obj(blocks[0])
	action, err := ParseAction(obj(b.Get("metadata")), str(b.Get("body")))
	if err != nil {
		return nil, &JobStorageError{err}
	}
	return action, nil
}
func (f *jobFiles) action(id string) (*Object, error) {
	if err := f.load(); err != nil {
		return nil, err
	}
	owner, ok := f.owners[id]
	if !ok {
		return nil, nil
	}
	if owner == "" {
		action, err := f.readStandalone(id)
		if errors.Is(err, os.ErrNotExist) {
			return nil, nil
		}
		return action, err
	}
	chat, err := f.chat(owner)
	if err != nil {
		return nil, err
	}
	for _, items := range actionMaps(chat) {
		if action := obj(items.Get(id)); action != nil {
			return action, nil
		}
	}
	return nil, nil
}
func (f *jobFiles) get(id string) (row *Object, err error) {
	if !jobIDPattern.MatchString(id) {
		return nil, nil
	}
	defer func() {
		if err != nil {
			if f.known[id] != nil {
				f.unreadable[id] = true
			}
			f.unsafe = true
		}
	}()
	action, err := f.action(id)
	if err != nil {
		return nil, err
	}
	if action == nil && len(f.unavailable) > 0 {
		return nil, jobStorage("Action inventory is incomplete")
	}
	if action == nil && f.known[id] != nil && jobPending(f.known[id]) {
		return nil, jobStorage("Unfinished action record is missing")
	}
	if action == nil && f.known[id] != nil && f.known[id].Get("deliveredAt") == nil && !truth(f.known[id].Get("archived")) {
		directory := f.root
		if f.owners[id] != "" {
			directory = f.chats
		}
		if _, err := storage.ReadDirectory(directory); err != nil {
			return nil, &JobStorageError{err}
		}
		if f.owners[id] == "" {
			return nil, jobStorage("Undelivered action record is missing; restore it before retrieving its result")
		}
	}
	if action != nil {
		row, err = parseJob(action.Get("meta"))
		if err != nil {
			return nil, &JobStorageError{err}
		}
		f.remember(row)
	}
	delete(f.unreadable, id)
	f.safety()
	return row, nil
}
func (f *jobFiles) list(statuses any, session string, delivery bool) ([]any, error) {
	if err := f.load(); err != nil {
		return nil, err
	}
	rows := []any{}
	for _, id := range slices.Clone(f.ids) {
		if !f.active[id] {
			continue
		}
		row, err := f.get(id)
		if err != nil || row == nil || truth(row.Get("archived")) {
			continue
		}
		if (statuses == nil || slices.Contains(arr(statuses), row.Get("status"))) && (session == "" || obj(row.Get("owner")).Get("sessionId") == session) && (!delivery || (!jobPending(row) && row.Get("deliveredAt") == nil)) {
			rows = append(rows, row)
		}
	}
	sort.SliceStable(rows, func(i, j int) bool { return num(obj(rows[i]).Get("order")) < num(obj(rows[j]).Get("order")) })
	return rows, nil
}
func (f *jobFiles) requireInventory(session string) error {
	if err := f.load(); err != nil {
		return err
	}
	for _, failed := range f.unavailable {
		if session == "" || failed.owner == "" || failed.owner == session {
			return jobStorage("Action inventory is unreadable")
		}
	}
	for id := range f.unreadable {
		if session == "" || obj(f.known[id].Get("owner")).Get("sessionId") == session {
			return jobStorage("Action inventory is unreadable")
		}
	}
	return nil
}
func (f *jobFiles) reserve() (float64, error) {
	if err := f.load(); err != nil {
		return 0, err
	}
	f.allocation = max(f.allocation+1, f.now*1000)
	if !jobInteger(f.allocation) {
		return 0, fmt.Errorf("Action sequence exhausted")
	}
	return f.allocation, nil
}
func (f *jobFiles) read(id, relative string) (*Object, error) {
	if !jobPayloadPattern.MatchString(relative) {
		return nil, fmt.Errorf("Invalid action payload")
	}
	action, err := f.action(id)
	if err != nil || action == nil {
		return nil, err
	}
	row, err := parseJob(action.Get("meta"))
	if err != nil {
		return nil, &JobStorageError{err}
	}
	var message *Object
	if owner := f.owners[id]; owner != "" {
		chat, err := f.chat(owner)
		if err != nil {
			return nil, err
		}
		message = messageByID(chat, obj(row.Get("owner")).Get("messageId"))
	}
	inputRef, resultRef := obj(row.Get("input_ref")), obj(row.Get("result_ref"))
	if relative == "args.json" && inputRef != nil {
		call := jobPart(message, "tool_call", str(inputRef.Get("part")))
		if call == nil || jobHash(string(Encode(call.Get("args")))) != inputRef.Get("source") {
			return nil, jobStorage("The action's original input was edited")
		}
		return New("revision", inputRef.Get("revision"), "value", clone(call.Get("args"))), nil
	}
	payloads := obj(action.Get("payloads"))
	if !payloads.Has(relative) {
		return nil, nil
	}
	value, err := parseJobPayload(clone(payloads.Get(relative)))
	if err != nil {
		return nil, jobStorage(fmt.Sprintf("Tool job %s checkpoint %s unavailable; recovery will retry", id, relative))
	}
	if relative == "result.json" && resultRef != nil {
		result := jobPart(message, "tool_result", str(resultRef.Get("part")))
		if result == nil || jobHash(str(result.Get("result"))) != resultRef.Get("source") {
			return nil, jobStorage("The action's original outcome was edited")
		}
		fields := obj(resultRef.Get("fields"))
		for _, field := range fields.Keys() {
			span := arr(fields.Get(field))
			if len(span) != 2 || obj(value.Get("value")) == nil {
				return nil, jobStorage("Invalid action outcome reference")
			}
			text := sliceUTF16(str(result.Get("result")), int(num(span[0])), int(num(span[0])+num(span[1])))
			var decoded any = text
			if field != "text" {
				decoded, err = Decode([]byte(text))
				if err != nil {
					return nil, &JobStorageError{err}
				}
			}
			obj(value.Get("value")).Set(field, decoded)
		}
	}
	return value, nil
}
func jobHash(text string) string {
	return fmt.Sprintf("%x", sha256.Sum256([]byte(jsonvalue.UTF8(text))))
}
func jobPart(message *Object, kind, id string) *Object {
	for _, v := range arr(obj(message.Get("content")).Get("parts")) {
		part := obj(v)
		if part.Get("type") == kind && part.Get("id") == id {
			return part
		}
	}
	return nil
}
func (f *jobFiles) commit(row, writes *Object) error {
	if err := f.load(); err != nil {
		return err
	}
	if _, err := parseJob(row); err != nil {
		return err
	}
	id := str(row.Get("id"))
	old, err := f.action(id)
	if err != nil {
		return err
	}
	if old != nil && num(obj(old.Get("meta")).Get("revision"))+1 != num(row.Get("revision")) {
		return jobStorage("Action changed concurrently")
	}
	action := New("meta", clone(row), "payloads", obj(old.Get("payloads")).Copy())
	for _, path := range writes.Keys() {
		if !jobPayloadPattern.MatchString(path) {
			return fmt.Errorf("Invalid action payload")
		}
		obj(action.Get("payloads")).Set(path, New("revision", row.Get("revision"), "value", clone(writes.Get(path))))
	}
	owner := obj(row.Get("owner"))
	if session := owner.Get("sessionId"); session != nil && (!isString(session) || str(session) == "") {
		return fmt.Errorf("Invalid conversation ID")
	}
	return f.publish(id, str(owner.Get("sessionId")), action, owner.Get("messageId"), "")
}
func (f *jobFiles) writeChat(chat *Object, observed string) error {
	_, err := Write(f.chats, chat, false, "", observed)
	if errors.Is(err, errConversationChanged) {
		return jobStorage("Conversation changed while saving an action; recovery will reread it and retry")
	}
	return err
}
func (f *jobFiles) publish(id, owner string, action *Object, messageID any, observed string) error {
	if owner != "" {
		snapshot, err := Read(f.chats, owner)
		if err != nil {
			return &JobStorageError{err}
		}
		chat := obj(snapshot.Get("chat"))
		if chat == nil {
			return jobStorage("Action's conversation is unavailable")
		}
		if observed == "" {
			observed = str(snapshot.Get("fingerprint"))
		}
		chat = obj(clone(chat))
		for _, items := range actionMaps(chat) {
			items.Del(id)
		}
		target := chat
		if message := messageByID(chat, messageID); message != nil {
			target = message
		}
		target.Ensure("actions").Set(id, action)
		if err = f.writeChat(chat, observed); err != nil {
			return err
		}
	} else {
		path, err := f.standalone(id)
		if err != nil {
			return err
		}
		text, err := SerializeAction(id, action)
		if err != nil {
			return err
		}
		if err = Atomic(path, text, false); err != nil {
			return err
		}
	}
	row, err := parseJob(action.Get("meta"))
	if err != nil {
		return err
	}
	f.index(id, owner, row)
	return nil
}
func (f *jobFiles) removeCompleted(id string) error {
	stored, err := f.action(id)
	if err != nil || stored == nil {
		return err
	}
	action := obj(clone(stored))
	row, err := parseJob(action.Get("meta"))
	if err != nil {
		return &JobStorageError{err}
	}
	if jobPending(row) {
		return fmt.Errorf("Only finished actions can be retired")
	}
	owner := f.owners[id]
	forget := func() {
		f.forgetRetained(id)
		delete(f.owners, id)
		delete(f.active, id)
		delete(f.calls, str(row.Get("callKey")))
		delete(f.known, id)
		f.ids = slices.DeleteFunc(f.ids, func(v string) bool { return v == id })
	}
	if owner == "" {
		path, err := f.standalone(id)
		if err != nil {
			return err
		}
		if err = storage.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
		forget()
		return nil
	}
	snapshot, err := Read(f.chats, owner)
	if err != nil {
		return &JobStorageError{err}
	}
	chat := obj(snapshot.Get("chat"))
	messageID := obj(row.Get("owner")).Get("messageId")
	deleted := truth(obj(obj(chat.Get("metadata")).Get("meta")).Get("deleted"))
	if chat != nil && (deleted || (truth(messageID) && messageByID(chat, messageID) == nil)) {
		chat = obj(clone(chat))
		for _, items := range actionMaps(chat) {
			items.Del(id)
		}
		if err = f.writeChat(chat, str(snapshot.Get("fingerprint"))); err != nil {
			return err
		}
		empty := true
		for _, items := range actionMaps(chat) {
			empty = empty && len(items.Keys()) == 0
		}
		if deleted && empty {
			path, err := Path(f.chats, owner)
			if err != nil {
				return err
			}
			if err = storage.Remove(path); err != nil {
				return err
			}
		}
		forget()
		return nil
	}
	payloads, meta := obj(action.Get("payloads")), obj(action.Get("meta"))
	for _, path := range payloads.Keys() {
		// Iteration outcomes remain canonical read_tool_result/loop_results targets.
		if path != "args.json" && path != "result.json" && !strings.HasPrefix(path, "iterations/") {
			payloads.Del(path)
		}
	}
	message := messageByID(chat, messageID)
	call := jobPart(message, "tool_call", str(row.Get("callId")))
	input := obj(payloads.Get("args.json"))
	if input != nil && call != nil && string(Encode(input.Get("value"))) == string(Encode(call.Get("args"))) {
		meta.Set("input_ref", New("part", call.Get("id"), "source", jobHash(string(Encode(call.Get("args")))), "revision", input.Get("revision")))
		payloads.Del("args.json")
	}
	var outcome *Object
	for _, v := range arr(obj(message.Get("content")).Get("parts")) {
		part := obj(v)
		if part.Get("type") == "tool_result" && (part.Get("id") == "job-result:"+id || part.Get("id") == row.Get("callId")) {
			outcome = part
		}
	}
	output := obj(obj(payloads.Get("result.json")).Get("value"))
	if output != nil && outcome != nil {
		fields := New()
		for _, field := range []string{"text", "data", "artifacts"} {
			if !output.Has(field) {
				continue
			}
			text := str(output.Get(field))
			if field != "text" {
				text = string(Encode(output.Get(field)))
			}
			if offset := strings.Index(str(outcome.Get("result")), text); offset >= 0 {
				fields.Set(field, []any{float64(len(codeUnits(str(outcome.Get("result"))[:offset]))), float64(len(codeUnits(text)))})
				output.Del(field)
			}
		}
		if len(fields.Keys()) > 0 {
			meta.Set("result_ref", New("part", outcome.Get("id"), "source", jobHash(str(outcome.Get("result"))), "fields", fields))
		}
	}
	meta.Set("archived", true)
	meta.Set("resources", []any{})
	meta.Set("dependencies", []any{})
	meta.Set("event", nil)
	return f.publish(id, owner, action, messageID, str(snapshot.Get("fingerprint")))
}

var jobIterationPattern = regexp.MustCompile(`^iterations/(\d+)/meta\.json$`)

func (f *jobFiles) iterationIDs(id string) ([]any, error) {
	action, err := f.action(id)
	if err != nil {
		return nil, err
	}
	ids := []any{}
	for _, path := range obj(action.Get("payloads")).Keys() {
		if match := jobIterationPattern.FindStringSubmatch(path); match != nil {
			n, _ := strconv.ParseFloat(match[1], 64)
			ids = append(ids, n)
		}
	}
	sort.SliceStable(ids, func(i, j int) bool { return num(ids[i]) < num(ids[j]) })
	return ids, nil
}
