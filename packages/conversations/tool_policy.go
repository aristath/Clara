package conversations

import (
	_ "embed"
	"errors"
	"fmt"
	settings "github.com/aristath/go-settings"
	j "github.com/aristath/go-storage/jsonvalue"
	"golang.org/x/text/cases"
	"golang.org/x/text/collate"
	"golang.org/x/text/language"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strings"
)

//go:embed tool-groups.json
var toolGroupJSON []byte
var toolGroupDescriptions = func() *Object {
	v, err := Decode(toolGroupJSON)
	if err != nil {
		panic(err)
	}
	return obj(v)
}()
var toolGroupSlug = regexp.MustCompile(`[^a-z0-9]+`)
var parentPrivateTools = []string{"inner_thought_return", "inner_thought_terminate", "inner_thought_source", "autonomy_rest", "display_set", "display_attention"}
var advancedTools = []string{"run_shell", "write_file"}

// IsInnerProfile identifies the two private execution profiles.
func IsInnerProfile(profile string) bool {
	return profile == "inner_thought" || profile == "inner_autonomy"
}

// A snapshot lasts one calculation. Its reader reuses rows across parent checks,
// never across requests, so live privacy and permission changes stay authoritative.
type toolAccess struct {
	a              *autonomyRequest
	scope, profile *Object
	reads          map[string]inspectedRead
}

func (a *autonomyRequest) toolAccess() *toolAccess {
	scope := obj(a.q.Get("scope"))
	p := &toolAccess{a: a, scope: scope, reads: map[string]inspectedRead{}}
	if scope != nil {
		profiles := obj(settings.NormalizeToolPermissions(obj(scope.Get("settings")).Get("toolPermissions")).Get("profiles"))
		p.profile = obj(profiles.Get(str(scope.Get("profile"))))
		// Retained legacy jobs use the predecessor's base defaults for unknown profiles.
		if p.profile == nil {
			p.profile = obj(obj(settings.NormalizeToolPermissions(nil).Get("profiles")).Get("playbooks"))
		}
	}
	return p
}
func (p *toolAccess) read(id string) (*Object, error) {
	if r, ok := p.reads[id]; ok {
		return r.chat, r.err
	}
	row, _, err := p.a.privacyRead(str(p.a.q.Get("directory")), id)
	meta := obj(obj(row.Get("chat")).Get("metadata"))
	path := filepath.Join(str(p.a.q.Get("directory")), id+".md")
	known := p.a.guard.Ensure("files")
	if err == nil && meta != nil && !known.Has(path) {
		known.Set(path, true)
	}
	if err == nil && meta == nil && p.a.q.Get("command") == "authorize" && known.Has(path) && !strings.HasPrefix(str(known.Get(path)), "deleted:") {
		err = stateStorage(errors.New("Conversation metadata is unavailable; restore the record before authorizing tools"))
	}
	p.reads[id] = inspectedRead{chat: meta, err: err}
	return meta, err
}
func (p *toolAccess) advanced(session string) (bool, error) {
	if p.scope != nil {
		profile := str(p.scope.Get("profile"))
		if profile == "playbooks" || IsInnerProfile(profile) {
			return true, nil
		}
	}
	if session == "" {
		return false, nil
	}
	metadata, err := p.read(session)
	if err != nil || metadata == nil {
		return false, err
	}
	locked, err := privacyLocked(metadata, str(p.a.q.Get("userId")), arr(p.a.q.Get("unlocked")), p.read)
	if err != nil || locked {
		return false, err
	}
	// Privacy already validated ownership, cycles, and every parent lock. Reuse
	// those same rows to find the preference, retaining the predecessor's 32-row limit.
	for depth := 0; metadata != nil && depth < 32; depth++ {
		value := obj(metadata.Get("meta"))
		if !worker(value) {
			return value.Get("advanced_tools_enabled") == true, nil
		}
		parent := str(obj(value.Get("system")).Get("parentSessionId"))
		if parent == "" {
			break
		}
		metadata, err = p.read(parent)
		if err != nil {
			return false, err
		}
	}

	return false, nil
}
func (p *toolAccess) worker() (bool, error) {
	if p.scope == nil || !IsInnerProfile(str(p.scope.Get("profile"))) || !truth(p.scope.Get("sessionId")) {
		return false, nil
	}
	row, err := p.read(str(p.scope.Get("sessionId")))
	if err == nil && row == nil {
		err = stateStorage(errors.New("Conversation metadata is unavailable; restore the record before authorizing private-session tools"))
	}
	return worker(obj(row.Get("meta"))), err
}
func (p *toolAccess) allowed(name string) bool {
	if p.scope == nil {
		return true
	}
	tools := obj(p.profile.Get("tools"))
	// The TS predecessor's inherited Object members are not permission overrides.
	switch name {
	case "__proto__":
		return false
	case "constructor", "__defineGetter__", "__defineSetter__", "hasOwnProperty", "__lookupGetter__", "__lookupSetter__", "isPrototypeOf", "propertyIsEnumerable", "toString", "valueOf", "toLocaleString":
		if !tools.Has(name) {
			return false
		}
	}
	value := tools.Get(name)
	if !tools.Has(name) {
		value = p.profile.Get("default")
	}
	return value == "allow"
}
func (p *toolAccess) selectNames(names []any) ([]any, error) {
	if p.scope == nil {
		return names, nil
	}
	advanced, err := p.advanced(str(p.scope.Get("sessionId")))
	if err != nil {
		return nil, err
	}
	worker, err := p.worker()
	if err != nil {
		return nil, err
	}
	result := []any{}
	for _, v := range names {
		name := str(v)
		if (advanced || !slices.Contains(advancedTools, name)) && (!worker || !slices.Contains(parentPrivateTools, name)) && p.allowed(name) {
			result = append(result, v)
		}
	}
	return result, nil
}

func (p *toolAccess) authorize(name string) error {
	if p.scope == nil {
		return nil
	}
	if session := str(p.scope.Get("sessionId")); session != "" {
		metadata, err := p.read(session)
		if err != nil {
			return err
		}
		if metadata == nil && p.a.deletedConversation(str(p.a.q.Get("directory")), session) != "" {
			return errors.New("Conversation was deleted")
		}
	}
	if slices.Contains(parentPrivateTools, name) {
		w, err := p.worker()
		if err != nil {
			return err
		}
		if w {
			return fmt.Errorf("Tool \"%s\" belongs to the parent private session, not its delegated branch.", name)
		}
	}
	if slices.Contains(advancedTools, name) {
		enabled, err := p.advanced(str(p.scope.Get("sessionId")))
		if err != nil {
			return err
		}
		if !enabled {
			return fmt.Errorf("Tool \"%s\" requires advanced tools to be enabled for this session.", name)
		}
	}
	if p.allowed(name) {
		return nil
	}
	profile := str(p.scope.Get("profile"))
	labels := map[string]string{"chat": "Chat", "playbooks": "Playbooks", "inner_thought": "Inner thoughts", "inner_autonomy": "Self-directed time"}
	label := labels[profile]
	if label == "" {
		label = profile
	}
	return fmt.Errorf("Tool \"%s\" is denied for %s.", name, label)
}
func toolBuiltinGroup(category string) *Object {
	id := strings.Trim(toolGroupSlug.ReplaceAllString(cases.Lower(language.Und).String(j.Trim(category)), "-"), "-")
	if id == "" {
		id = "other"
	}
	description := toolGroupDescriptions.Get(category)
	if description == nil {
		description = category
	}
	return New("id", id, "description", description)
}
func toolMCPGroup(server *Object) *Object {
	if truth(server.Get("group")) {
		group := server.Get("group")
		description := group
		if group == "web" {
			description = toolGroupDescriptions.Get("Web")
		}
		return New("id", group, "description", description)
	}
	name := str(server.Get("name"))
	if slices.Contains([]string{"searxng", "firefox"}, strings.ToLower(name)) {
		return New("id", "web", "description", toolGroupDescriptions.Get("Web"))
	}
	description := name
	for _, v := range []any{server.Get("description"), server.Get("title")} {
		if j.Trim(str(v)) != "" {
			description = str(v)
			break
		}
	}
	return New("id", "mcp:"+name, "description", description)
}
func toolServerPrefix(name string) string {
	var b strings.Builder
	for _, c := range codeUnits(name) {
		if c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || c == '_' || c == '-' {
			b.WriteByte(byte(c))
		} else {
			b.WriteByte('_')
		}
	}
	return sliceUTF16("mcp__"+b.String()+"__", 0, 54)
}
func toolCatalogGroup(tool *Object, servers []any) *Object {
	if tool.Get("source") != "mcp" {
		return toolBuiltinGroup(str(tool.Get("category")))
	}
	name := tool.Get("serverName")
	for _, v := range servers {
		server := obj(v)
		if server.Get("name") == name {
			return toolMCPGroup(server)
		}
	}
	return toolMCPGroup(New("name", name))
}

// Tool eligibility needs the canonical metadata, not unrelated message bodies.
// The effect owners retain their stricter history/publication checks at execution.
func (p *toolAccess) contextual(name, session string) (bool, error) {
	if session == "" {
		return false, nil
	}
	metadata, err := p.read(session)
	if err != nil || metadata == nil {
		return false, err
	}
	if name == "autonomy_rest" {
		return restToolAvailable(string(Encode(metadata.Get("meta"))), metadata.Get("archived_at"), p.a.q.Get("userId")), nil
	}
	locked, err := privacyLocked(metadata, str(p.a.q.Get("userId")), arr(p.a.q.Get("unlocked")), p.read)
	return followUpAvailable(New("metadata", metadata), locked), err
}
func (p *toolAccess) catalog(q *Object) ([]any, []any, []any, error) {
	bindings, servers, handles := arr(q.Get("bindings")), arr(q.Get("servers")), arr(q.Get("handles"))
	candidates := []any{}
	for _, v := range bindings {
		candidates = append(candidates, obj(v).Get("name"))
	}
	filtered, err := p.selectNames(candidates)
	if err != nil {
		return nil, nil, nil, err
	}
	names := map[string]bool{}
	for _, v := range filtered {
		names[str(v)] = true
	}
	permitted := []any{}
	groups := New()
	for _, v := range bindings {
		b := obj(v)
		if !names[str(b.Get("name"))] {
			continue
		}
		c := obj(b.Get("catalog"))
		if c.Get("source") == "builtin" && (b.Get("name") == "autonomy_rest" || b.Get("name") == "chat_follow_up") {
			eligible, err := p.contextual(str(b.Get("name")), str(q.Get("sessionId")))
			if err != nil {
				return nil, nil, nil, err
			}
			if !eligible {
				continue
			}
		}
		parent := "core:" + str(toolBuiltinGroup(str(c.Get("category"))).Get("id"))
		if c.Get("source") == "mcp" {
			parent = "mcp:" + str(c.Get("serverName"))
		}
		permitted = append(permitted, b.Copy().Merge(New("parentId", parent)))
		g := toolCatalogGroup(c, servers)
		groups.Set(str(g.Get("id")), g)
	}
	sources := []any{}
	for _, v := range servers {
		server := obj(v)
		name := server.Get("name")
		connected := false
		for _, h := range handles {
			if obj(h).Get("name") == name {
				connected = true
				break
			}
		}
		allowed := p.scope == nil || p.profile.Get("default") == "allow"
		if connected {
			allowed = false
			for _, b := range permitted {
				if obj(obj(b).Get("catalog")).Get("serverName") == name {
					allowed = true
					break
				}
			}
		} else if !allowed {
			prefix := toolServerPrefix(str(name))
			tools := obj(p.profile.Get("tools"))
			for _, k := range tools.Keys() {
				if tools.Get(k) == "allow" && strings.HasPrefix(k, prefix) {
					allowed = true
					break
				}
			}
		}
		if allowed {
			sources = append(sources, v)
			g := toolMCPGroup(server)
			id := str(g.Get("id"))
			if !groups.Has(id) {
				groups.Set(id, g)
			}
		}
	}
	guide := []any{}
	for _, key := range groups.Keys() {
		guide = append(guide, groups.Get(key))
	}
	order := collate.New(language.Und)
	sort.SliceStable(guide, func(i, k int) bool {
		return order.CompareString(str(obj(guide[i]).Get("id")), str(obj(guide[k]).Get("id"))) < 0
	})
	return permitted, sources, guide, nil
}
func (a *autonomyRequest) toolPolicy() (any, error) {
	q := a.q
	p := a.toolAccess()
	switch str(q.Get("command")) {
	case "advanced":
		return p.advanced(str(q.Get("sessionId")))
	case "permitted":
		result := []any{}
		for _, name := range arr(q.Get("names")) {
			if p.allowed(str(name)) {
				result = append(result, name)
			}
		}
		return result, nil
	case "authorize-playbook":
		return nil, p.authorizePlaybook(obj(q.Get("playbook")))
	case "authorize":
		name := str(q.Get("name"))
		if err := p.authorize(name); err != nil {
			return nil, err
		}
		if q.Get("exposure") == true {
			if name == "autonomy_rest" || name == "chat_follow_up" {
				return p.contextual(name, str(q.Get("sessionId")))
			}
			return true, nil
		}
		return nil, nil
	case "catalog", "visible", "complete", "discover":
		bindings, sources, groups, err := p.catalog(q)
		if err != nil {
			return nil, err
		}
		command := str(q.Get("command"))
		if command == "catalog" {
			names := []any{}
			for _, b := range bindings {
				names = append(names, obj(b).Get("name"))
			}
			return names, nil
		}
		discovered, used, called := arr(q.Get("discovered")), arr(q.Get("used")), arr(q.Get("called"))
		if command == "visible" {
			names := []any{}
			profile := str(p.scope.Get("profile"))
			for _, v := range bindings {
				b := obj(v)
				name := str(b.Get("name"))
				direct := p.scope != nil && profile != "playbooks" && slices.Contains([]string{"presence_write", "display_set", "display_attention", "display_status", "inner_thought_terminate"}, name)
				image := profile != "playbooks" && slices.Contains([]string{"generate_image", "edit_image"}, name)
				if direct || image || slices.Contains(discovered, any(name)) || slices.Contains(used, any(name)) {
					names = append(names, b.Get("name"))
				}
			}
			return New("groups", groups, "names", names), nil
		}
		if command == "complete" {
			families := []any{}
			for _, v := range bindings {
				b := obj(v)
				c := obj(b.Get("catalog"))
				if slices.Contains(called, b.Get("name")) && (c.Get("source") == "mcp" || c.Get("category") == "Conversation memory") {
					families = append(families, b.Get("parentId"))
				}
			}
			retained := append([]any{}, called...)
			for _, v := range bindings {
				b := obj(v)
				if slices.Contains(families, b.Get("parentId")) && !slices.Contains(retained, b.Get("name")) {
					retained = append(retained, b.Get("name"))
				}
			}
			next := append([]any{}, used...)
			for _, name := range retained {
				for _, v := range bindings {
					if obj(v).Get("name") == name && !slices.Contains(next, name) {
						next = append(next, name)
						break
					}
				}
			}
			for _, name := range called {
				if slices.Contains(discovered, name) {
					discovered = []any{}
					break
				}
			}
			return New("used", next, "discovered", discovered), nil
		}
		group := q.Get("group")
		if q.Has("args") {
			var err error
			group, err = toolDiscoveryGroup(obj(q.Get("args")))
			if err != nil {
				return nil, err
			}
		}
		if group == nil {
			return New("status", "groups", "groups", groups), nil
		}
		known := false
		for _, g := range groups {
			if obj(g).Get("id") == group {
				known = true
				break
			}
		}
		if !known && !q.Has("selected") {
			return New("status", "unknown_group", "group", group, "groups", groups, "tools", []any{}), nil
		}
		selected := []any{}
		for _, s := range sources {
			if toolMCPGroup(obj(s)).Get("id") == group {
				selected = append(selected, s)
			}
		}
		if q.Has("selected") {
			selected = arr(q.Get("selected"))
		}
		if q.Get("prepare") == true {
			return New("servers", selected, "group", group), nil
		}
		tools := []any{}
		for _, v := range bindings {
			b := obj(v)
			c := obj(b.Get("catalog"))
			if toolCatalogGroup(c, arr(q.Get("servers"))).Get("id") == group {
				tools = append(tools, c.Copy().Merge(New("description", sliceUTF16(str(c.Get("description")), 0, 500), "parent", b.Get("parentId"))))
			}
		}
		unavailable := []any{}
		for _, v := range selected {
			s := obj(v)
			state := New("status", "unavailable", "reason", "connection_failed")
			for _, r := range arr(q.Get("states")) {
				if obj(r).Get("name") == s.Get("name") {
					state = obj(r)
					break
				}
			}
			rejected := slices.Contains(arr(q.Get("rejected")), s.Get("name"))
			if !rejected && state.Get("status") == "available" {
				continue
			}
			item := New("name", s.Get("name"), "status", state.Get("status"))
			for _, key := range []string{"reason", "lastAttemptAt"} {
				if truth(state.Get(key)) {
					item.Set(key, state.Get(key))
				}
			}
			if rejected {
				item.Set("status", "unavailable")
				item.Set("reason", "connection_failed")
			}
			unavailable = append(unavailable, item)
		}
		instructions := []any{}
		for _, h := range arr(q.Get("handles")) {
			handle := obj(h)
			if !truth(handle.Get("instructions")) {
				continue
			}
			for _, s := range selected {
				if obj(s).Get("name") == handle.Get("name") {
					text := str(handle.Get("instructions"))
					if handle.Get("name") == "songya" {
						text += "\n\nClara supplies user " + quote(str(q.Get("userId"))) + " automatically for queries and new records. Updates preserve ownership unless user is supplied."
					}
					instructions = append(instructions, New("server", handle.Get("name"), "text", text))
					break
				}
			}
		}
		status := "listed"
		if len(unavailable) > 0 {
			status = "unavailable"
			if len(tools) > 0 {
				status = "partial"
			}
		}
		return New("group", group, "status", status, "complete", len(unavailable) == 0, "tools", tools, "instructions", instructions, "unavailable_sources", unavailable), nil
	}
	return nil, errors.New("Unknown tool policy operation")
}

func toolDiscoveryGroup(args *Object) (any, error) {
	for _, k := range args.Keys() {
		if k != "group" {
			return nil, errors.New("tools_list accepts only an optional group")
		}
	}
	if args.Has("group") && (!isString(args.Get("group")) || j.Trim(str(args.Get("group"))) == "") {
		return nil, errors.New("Tool group must be a nonempty string")
	}
	if !args.Has("group") {
		return nil, nil
	}
	return j.Trim(str(args.Get("group"))), nil
}
