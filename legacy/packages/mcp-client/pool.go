package mcpclient

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strconv"
	"sync"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

type Config struct {
	Name        string            `json:"name"`
	Title       *string           `json:"title,omitempty"`
	Description *string           `json:"description,omitempty"`
	Transport   string            `json:"transport,omitempty"`
	Command     string            `json:"command,omitempty"`
	Args        []string          `json:"args,omitempty"`
	Env         map[string]string `json:"env,omitempty"`
	URL         string            `json:"url,omitempty"`
	Headers     map[string]string `json:"headers,omitempty"`
}
type Tool struct {
	Name        string  `json:"name"`
	Description *string `json:"description,omitempty"`
	InputSchema any     `json:"inputSchema"`
}
type Handle struct {
	Instructions string  `json:"instructions,omitempty"`
	ID           string  `json:"id"`
	Generation   string  `json:"generation"`
	Name         string  `json:"name"`
	Title        *string `json:"title,omitempty"`
	Description  *string `json:"description,omitempty"`
	Transport    string  `json:"transport"`
	Tools        []Tool  `json:"tools"`
}
type ServerState struct {
	Name          string `json:"name"`
	Status        string `json:"status"`
	Reason        string `json:"reason,omitempty"`
	LastAttemptAt int64  `json:"lastAttemptAt,omitempty"`
}
type GenerationSpec struct {
	ID     string `json:"id"`
	Config Config `json:"config"`
}

// These are control-plane observations retained by Core, never files or call receipts.
type State struct {
	Version     uint64              `json:"version"`
	Next        uint64              `json:"next"`
	Current     map[string]string   `json:"current"`
	Generations []GenerationSpec    `json:"generations"`
	Leases      map[string][]string `json:"leases"`
}
type Snapshot struct {
	Handles []*Handle     `json:"handles"`
	States  []ServerState `json:"states"`
}
type generation struct {
	GenerationSpec
	key          string
	context      context.Context
	cancel       context.CancelFunc
	session      *mcp.ClientSession
	handle       *Handle
	reason       string
	attempted    int64
	attempt      chan struct{}
	changed      chan struct{}
	retry        *time.Timer
	failures     int
	refs, active int
	closed       bool
	stopped      chan struct{}
}
type Pool struct {
	mu            sync.Mutex
	ctx           context.Context
	version, next uint64
	namespace     string
	current       map[string]string
	generations   map[string]*generation
	leases        map[string][]string
	restored      bool
}

func NewPool(ctx context.Context) *Pool {
	return &Pool{ctx: ctx, namespace: rand.Text(), current: map[string]string{}, generations: map[string]*generation{}, leases: map[string][]string{}}
}
func configKey(c Config) string {
	var value any
	transport := c.Transport
	if transport == "" {
		if c.URL != "" {
			transport = "http"
		} else {
			transport = "stdio"
		}
	}
	if transport == "http" || transport == "http-adapter" {
		value = []any{c.Name, transport, c.URL, c.Headers}
	} else {
		value = []any{c.Name, "stdio", c.Command, c.Args, c.Env}
	}
	data, _ := json.Marshal(value)
	return string(data)
}
func (p *Pool) newGeneration(spec GenerationSpec) *generation {
	ctx, cancel := context.WithCancel(p.ctx)
	return &generation{GenerationSpec: spec, key: configKey(spec.Config), context: ctx, cancel: cancel, changed: make(chan struct{}), stopped: make(chan struct{})}
}
func (p *Pool) Restore(state *State) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.restored {
		return
	}
	p.restored = true
	if state == nil {
		return
	}
	p.version, p.next = state.Version, state.Next
	for _, spec := range state.Generations {
		p.generations[spec.ID] = p.newGeneration(spec)
	}
	for name, id := range state.Current {
		if p.generations[id] != nil {
			p.current[name] = id
		}
	}
	for id, ids := range state.Leases {
		p.leases[id] = slices.Clone(ids)
		for _, gid := range ids {
			if g := p.generations[gid]; g != nil {
				g.refs++
			}
		}
	}
}
func (p *Pool) State() State {
	p.mu.Lock()
	defer p.mu.Unlock()
	state := State{Version: p.version, Next: p.next, Current: map[string]string{}, Leases: map[string][]string{}, Generations: []GenerationSpec{}}
	for name, id := range p.current {
		state.Current[name] = id
	}
	for id, ids := range p.leases {
		state.Leases[id] = slices.Clone(ids)
	}
	ids := []string{}
	for id, g := range p.generations {
		if !g.closed && (p.current[g.Config.Name] == id || g.refs > 0) {
			ids = append(ids, id)
		}
	}
	slices.Sort(ids)
	for _, id := range ids {
		state.Generations = append(state.Generations, p.generations[id].GenerationSpec)
	}
	return state
}
func (g *generation) notify() { close(g.changed); g.changed = make(chan struct{}) }
func (p *Pool) closeUnused(g *generation) {
	if g == nil || g.closed || p.current[g.Config.Name] == g.ID || g.refs > 0 || g.active > 0 {
		return
	}
	g.closed = true
	g.cancel()
	if g.retry != nil {
		g.retry.Stop()
		g.retry = nil
	}
	g.notify()
	g.handle = nil
	delete(p.generations, g.ID)
	attempt := g.attempt
	go func() {
		if attempt != nil {
			<-attempt
		}
		p.mu.Lock()
		session := g.session
		p.mu.Unlock()
		if session != nil {
			_ = session.Close()
		}
		close(g.stopped)
	}()
}
func (p *Pool) reconcile(configs []Config) {
	configured := map[string]bool{}
	for _, c := range configs {
		configured[c.Name] = true
	}
	for name, id := range p.current {
		if !configured[name] {
			delete(p.current, name)
			p.closeUnused(p.generations[id])
		}
	}
	for _, c := range configs {
		g := p.generations[p.current[c.Name]]
		if g != nil && g.key == configKey(c) {
			g.Config = c
			continue
		}
		p.next++
		id := p.namespace + ":g" + strconv.FormatUint(p.next, 10)
		next := p.newGeneration(GenerationSpec{ID: id, Config: c})
		p.generations[id] = next
		p.current[c.Name] = id
		if g != nil {
			p.closeUnused(g)
		}
	}
	p.version++
}
func (p *Pool) Reconcile(configs []Config) {
	p.mu.Lock()
	p.reconcile(configs)
	p.mu.Unlock()
	p.Supervise()
}
func (p *Pool) Acquire(id string, configs []Config) {
	p.mu.Lock()
	if _, exists := p.leases[id]; !exists {
		p.reconcile(configs)
		ids := []string{}
		seen := map[string]bool{}
		for _, c := range configs {
			if !seen[c.Name] {
				gid := p.current[c.Name]
				ids = append(ids, gid)
				p.generations[gid].refs++
				seen[c.Name] = true
			}
		}
		p.leases[id] = ids
		p.version++
	}
	p.mu.Unlock()
	p.Supervise()
}

// RetainGeneration borrows the connection selected by a live caller without
// reconciling it against settings which may have changed since discovery.
func (p *Pool) RetainGeneration(id, generation string) error {
	p.mu.Lock()
	if ids, exists := p.leases[id]; exists {
		p.mu.Unlock()
		if len(ids) == 1 && ids[0] == generation {
			return nil
		}
		return fmt.Errorf("MCP lease already belongs to another connection")
	}
	g := p.generations[generation]
	if g == nil || g.closed {
		p.mu.Unlock()
		return fmt.Errorf("Selected MCP connection is unavailable")
	}
	p.leases[id] = []string{generation}
	g.refs++
	p.version++
	p.mu.Unlock()
	p.Supervise()
	return nil
}

func (p *Pool) Release(id string) {
	p.mu.Lock()
	ids, exists := p.leases[id]
	if !exists {
		p.mu.Unlock()
		return
	}
	delete(p.leases, id)
	p.version++
	retiring := []*generation{}
	for _, gid := range ids {
		if g := p.generations[gid]; g != nil {
			g.refs--
			if p.current[g.Config.Name] != gid && g.refs == 0 {
				retiring = append(retiring, g)
			}
			p.closeUnused(g)
		}
	}
	p.mu.Unlock()
	for _, g := range retiring {
		<-g.stopped
	}
}
func (p *Pool) Snapshot(id string) Snapshot {
	p.mu.Lock()
	defer p.mu.Unlock()
	result := Snapshot{Handles: []*Handle{}, States: []ServerState{}}
	for _, gid := range p.leases[id] {
		g := p.generations[gid]
		if g == nil {
			continue
		}
		state := ServerState{Name: g.Config.Name, Status: "unavailable", Reason: g.reason, LastAttemptAt: g.attempted}
		if g.handle != nil {
			state.Status = "available"
			state.Reason = ""
			result.Handles = append(result.Handles, g.handle)
		} else if g.attempt != nil {
			state.Status = "connecting"
			state.Reason = ""
		}
		if state.Status == "unavailable" && state.Reason == "" {
			state.Reason = "connection_failed"
		}
		result.States = append(result.States, state)
	}
	return result
}
func (p *Pool) Supervise() {
	p.mu.Lock()
	ids := []string{}
	for _, id := range p.current {
		ids = append(ids, id)
	}
	p.mu.Unlock()
	for _, id := range ids {
		p.connect(id, false)
	}
}
func (p *Pool) connect(id string, force bool) <-chan struct{} {
	p.mu.Lock()
	defer p.mu.Unlock()
	g := p.generations[id]
	if g == nil || g.closed || g.context.Err() != nil || g.handle != nil {
		return nil
	}
	if g.attempt != nil {
		return g.attempt
	}
	if g.retry != nil {
		if !force {
			return nil
		}
		g.retry.Stop()
		g.retry = nil
	}
	g.attempt = make(chan struct{})
	done := g.attempt
	g.attempted = time.Now().UnixMilli()
	g.notify()
	config := g.Config
	go func() {
		session, handle, err := dial(g.context, config)
		p.mu.Lock()
		defer p.mu.Unlock()
		if g.closed {
			g.session = session
			g.attempt = nil
			close(done)
			return
		}
		if err == nil {
			handle.ID = rand.Text()
			handle.Generation = g.ID
			g.session = session
			g.handle = handle
			g.reason = ""
			g.failures = 0
		} else {
			g.reason = failureReason(err)
		}
		g.attempt = nil
		close(done)
		g.notify()
		if err != nil {
			p.reconnect(g)
		} else if session != nil {
			go func() {
				err := session.Wait()
				if err == nil {
					err = errors.New("transport closed")
				}
				p.unhealthy(id, session, handle, err)
			}()
		}
	}()
	return done
}
func (p *Pool) reconnect(g *generation) {
	if g.closed || p.current[g.Config.Name] != g.ID || g.retry != nil || g.attempt != nil {
		return
	}
	delays := []time.Duration{time.Second, 2 * time.Second, 5 * time.Second, 10 * time.Second, 30 * time.Second}
	delay := delays[min(g.failures, len(delays)-1)]
	g.failures++
	var retry *time.Timer
	retry = time.AfterFunc(delay, func() {
		p.mu.Lock()
		if g.retry != retry {
			p.mu.Unlock()
			return
		}
		g.retry = nil
		p.mu.Unlock()
		p.connect(g.ID, false)
	})
	g.retry = retry
}
func (p *Pool) unhealthy(id string, session *mcp.ClientSession, expected *Handle, err error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	g := p.generations[id]
	if g == nil || g.closed || (g.session != session || g.handle != expected) {
		return
	}
	g.handle = nil
	g.session = nil
	g.reason = failureReason(err)
	g.notify()
	p.reconnect(g)
	if session != nil {
		go session.Close()
	}
}
func (p *Pool) Initial(ctx context.Context, id string) {
	p.mu.Lock()
	ids := slices.Clone(p.leases[id])
	p.mu.Unlock()
	var wait sync.WaitGroup
	for _, gid := range ids {
		wait.Add(1)
		go func() {
			defer wait.Done()
			if done := p.connect(gid, false); done != nil {
				select {
				case <-done:
				case <-ctx.Done():
				}
			}
		}()
	}
	wait.Wait()
}
func (p *Pool) Ensure(ctx context.Context, lease, name string, wait bool) *Handle {
	p.mu.Lock()
	id := ""
	for _, gid := range p.leases[lease] {
		if g := p.generations[gid]; g != nil && g.Config.Name == name {
			id = gid
			break
		}
	}
	p.mu.Unlock()
	if id == "" {
		return nil
	}
	for {
		done := p.connect(id, !wait)
		if done != nil {
			select {
			case <-done:
			case <-ctx.Done():
				return nil
			}
		}
		p.mu.Lock()
		g := p.generations[id]
		if g == nil || g.closed {
			p.mu.Unlock()
			return nil
		}
		handle, changed := g.handle, g.changed
		retired := p.current[name] != id
		p.mu.Unlock()
		if handle != nil || !wait || retired {
			return handle
		}
		select {
		case <-changed:
		case <-ctx.Done():
			return nil
		}
	}
}
func (p *Pool) Call(ctx context.Context, id, name string, args json.RawMessage) (Result, error) {
	result, err := p.call(ctx, id, name, args)
	search := name == "searxng_web_search" && ctx.Err() != context.Canceled
	if err != nil {
		if search {
			message := err.Error()
			return Result{Fallback: &message, Images: []string{}}, nil
		}
		return Result{}, err
	}
	if search && needsSearchFallback(result) {
		message := result.Text
		return Result{Fallback: &message, Images: []string{}}, nil
	}
	return result, nil
}
func (p *Pool) call(ctx context.Context, id, name string, args json.RawMessage) (Result, error) {
	if err := ctx.Err(); err != nil {
		return Result{}, err
	}
	if done := p.connect(id, false); done != nil {
		select {
		case <-done:
		case <-ctx.Done():
			return Result{}, ctx.Err()
		}
	}
	p.mu.Lock()
	g := p.generations[id]
	if g == nil || g.closed || g.session == nil && g.handle == nil {
		p.mu.Unlock()
		return Result{}, errors.New("MCP server is reconnecting")
	}
	if !slices.ContainsFunc(g.handle.Tools, func(tool Tool) bool { return tool.Name == name }) {
		p.mu.Unlock()
		return Result{}, fmt.Errorf("MCP tool %q is unavailable", name)
	}
	session, config, handle := g.session, g.Config, g.handle
	g.active++
	p.mu.Unlock()
	defer func() { p.mu.Lock(); g.active--; p.closeUnused(g); p.mu.Unlock() }()
	data, err := invoke(ctx, config, session, name, args)
	if err != nil && !errors.Is(err, context.Canceled) {
		p.unhealthy(id, session, handle, err)
	}
	if err != nil {
		return Result{}, failedCall(config, err)
	}
	result := project(data)
	if result.IsError {
		result.Text = diagnostic(config, result.Text)
		for index, text := range result.TextParts {
			result.TextParts[index] = diagnostic(config, text)
		}
	}
	return result, nil
}
func (p *Pool) Shutdown() {
	p.mu.Lock()
	p.current = map[string]string{}
	p.leases = map[string][]string{}
	p.version++
	closing := []*generation{}
	for _, g := range p.generations {
		closing = append(closing, g)
		g.refs = 0
		p.closeUnused(g)
	}
	p.mu.Unlock()
	for _, g := range closing {
		<-g.stopped
	}
}
