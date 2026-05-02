package main

import (
	"context"
	"fmt"
	"os"
	"strings"
	"time"

	"github.com/charmbracelet/bubbles/textinput"
	tea "github.com/charmbracelet/bubbletea"
	"github.com/charmbracelet/lipgloss"
)

const (
	defaultMode = "balanced"
)

type model struct {
	client *APIClient

	width  int
	height int

	sessions             []Session
	sessionIndex         int
	messages             []ChatMessage
	assistantDraft       string
	composer             textinput.Model
	status               string
	err                  string
	mode                 string
	streaming            bool
	stream               <-chan streamEvent
	streamCancel         context.CancelFunc
	loadingSessions      bool
	loadingMessages      bool
	sessionsRetryAttempt int
}

type sessionsLoadedMsg struct {
	sessions []Session
	err      error
}

type retrySessionsMsg struct{}

type messagesLoadedMsg struct {
	sessionID string
	messages  []ChatMessage
	err       error
}

type sessionCreatedMsg struct {
	session Session
	err     error
}

type streamStartedMsg struct {
	ch     <-chan streamEvent
	cancel context.CancelFunc
	err    error
}

type streamTickMsg streamEvent

type cancelledMsg struct {
	err error
}

var (
	borderColor = lipgloss.Color("#284328")
	mutedColor  = lipgloss.Color("#7d8f7d")
	greenColor  = lipgloss.Color("#78d381")
	redColor    = lipgloss.Color("#f0b6b6")

	appStyle       = lipgloss.NewStyle().Background(lipgloss.Color("#050705")).Foreground(lipgloss.Color("#dff6df"))
	panelStyle     = lipgloss.NewStyle().Border(lipgloss.RoundedBorder()).BorderForeground(borderColor).Padding(0, 1)
	activeStyle    = lipgloss.NewStyle().Foreground(greenColor).Bold(true)
	mutedStyle     = lipgloss.NewStyle().Foreground(mutedColor)
	errorStyle     = lipgloss.NewStyle().Foreground(redColor)
	userStyle      = lipgloss.NewStyle().Foreground(lipgloss.Color("#dff6df")).Bold(true)
	assistantStyle = lipgloss.NewStyle().Foreground(greenColor).Bold(true)
)

func main() {
	baseURL := os.Getenv("ASSISTANT_BASE_URL")
	if baseURL == "" {
		baseURL = "http://127.0.0.1:3000"
	}
	userID := os.Getenv("ASSISTANT_USER")
	client := NewAPIClient(baseURL, userID)
	if len(os.Args) > 1 && os.Args[1] == "--smoke" {
		if err := smoke(client); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		return
	}
	p := tea.NewProgram(newModel(client), tea.WithAltScreen())
	if _, err := p.Run(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func smoke(client *APIClient) error {
	sessions, err := client.ListSessions(context.Background())
	if err != nil {
		return err
	}
	fmt.Printf("sessions=%d\n", len(sessions))
	if len(sessions) > 0 {
		messages, err := client.LoadMessages(context.Background(), sessions[0].ID)
		if err != nil {
			return err
		}
		fmt.Printf("active=%s messages=%d\n", sessions[0].Name, len(messages))
	}
	return nil
}

func newModel(client *APIClient) model {
	composer := textinput.New()
	composer.Placeholder = "Message..."
	composer.Prompt = "> "
	composer.CharLimit = 4000
	composer.Focus()
	return model{
		client:          client,
		composer:        composer,
		mode:            defaultMode,
		status:          "loading sessions",
		loadingSessions: true,
	}
}

func (m model) Init() tea.Cmd {
	return loadSessionsCmd(m.client)
}

func (m model) Update(msg tea.Msg) (tea.Model, tea.Cmd) {
	var cmds []tea.Cmd

	switch msg := msg.(type) {
	case tea.WindowSizeMsg:
		m.width = msg.Width
		m.height = msg.Height
	case tea.KeyMsg:
		switch msg.String() {
		case "ctrl+c", "ctrl+q":
			if m.streamCancel != nil {
				m.streamCancel()
			}
			return m, tea.Quit
		case "ctrl+n":
			if !m.streaming {
				m.status = "creating session"
				cmds = append(cmds, createSessionCmd(m.client))
			}
		case "ctrl+r":
			if !m.streaming {
				m.loadingSessions = true
				m.sessionsRetryAttempt = 0
				m.status = "refreshing sessions"
				m.err = ""
				cmds = append(cmds, loadSessionsCmd(m.client))
			}
		case "ctrl+s":
			m.mode = nextMode(m.mode)
			m.status = "mode: " + m.mode
		case "esc":
			if m.streaming && m.activeSessionID() != "" {
				if m.streamCancel != nil {
					m.streamCancel()
				}
				m.status = "cancelling"
				cmds = append(cmds, cancelCmd(m.client, m.activeSessionID()))
			}
		case "up":
			if !m.streaming && len(m.sessions) > 0 {
				m.sessionIndex = max(0, m.sessionIndex-1)
				m.loadingMessages = true
				m.status = "loading messages"
				cmds = append(cmds, loadMessagesCmd(m.client, m.activeSessionID()))
			}
		case "down":
			if !m.streaming && len(m.sessions) > 0 {
				m.sessionIndex = min(len(m.sessions)-1, m.sessionIndex+1)
				m.loadingMessages = true
				m.status = "loading messages"
				cmds = append(cmds, loadMessagesCmd(m.client, m.activeSessionID()))
			}
		case "enter":
			if !m.streaming {
				text := strings.TrimSpace(m.composer.Value())
				if text != "" && m.activeSessionID() != "" {
					m.composer.SetValue("")
					content := TextContent(text)
					m.messages = append(m.messages, ChatMessage{Role: "user", Content: content})
					m.err = ""
					m.status = "sending"
					cmds = append(cmds, startChatCmd(m.client, m.activeSessionID(), m.messages, content, m.mode))
				}
			}
		}
	case sessionsLoadedMsg:
		m.loadingSessions = false
		if msg.err != nil {
			m.err = msg.err.Error()
			delay := sessionsRetryDelay(m.sessionsRetryAttempt)
			m.sessionsRetryAttempt++
			m.status = fmt.Sprintf("offline; retrying in %s", delay)
			cmds = append(cmds, retrySessionsCmd(delay))
			break
		}
		m.sessionsRetryAttempt = 0
		m.err = ""
		m.sessions = msg.sessions
		if len(m.sessions) == 0 {
			m.status = "creating first session"
			cmds = append(cmds, createSessionCmd(m.client))
			break
		}
		if m.sessionIndex >= len(m.sessions) {
			m.sessionIndex = len(m.sessions) - 1
		}
		m.loadingMessages = true
		m.status = "loading messages"
		cmds = append(cmds, loadMessagesCmd(m.client, m.activeSessionID()))
	case sessionCreatedMsg:
		if msg.err != nil {
			m.err = msg.err.Error()
			m.status = "create failed"
			break
		}
		m.sessions = append([]Session{msg.session}, m.sessions...)
		m.sessionIndex = 0
		m.messages = nil
		m.assistantDraft = ""
		m.err = ""
		m.status = "new session"
	case messagesLoadedMsg:
		if msg.sessionID != "" && msg.sessionID != m.activeSessionID() {
			break
		}
		m.loadingMessages = false
		if msg.err != nil {
			m.err = msg.err.Error()
			m.status = "load failed"
			break
		}
		m.messages = msg.messages
		m.assistantDraft = ""
		m.err = ""
		m.status = "ready"
	case retrySessionsMsg:
		if !m.streaming && !m.loadingSessions {
			m.loadingSessions = true
			m.status = "retrying sessions"
			cmds = append(cmds, loadSessionsCmd(m.client))
		}
	case streamStartedMsg:
		if msg.err != nil {
			m.err = msg.err.Error()
			m.status = "send failed"
			cmds = append(cmds, loadMessagesCmd(m.client, m.activeSessionID()))
			break
		}
		m.streaming = true
		m.stream = msg.ch
		m.streamCancel = msg.cancel
		m.assistantDraft = ""
		m.status = "streaming"
		cmds = append(cmds, waitStreamCmd(msg.ch))
	case streamTickMsg:
		if msg.Err != nil {
			m.err = msg.Err.Error()
			m.status = "stream error"
			m.streaming = false
			m.streamCancel = nil
			cmds = append(cmds, loadMessagesCmd(m.client, m.activeSessionID()))
			break
		}
		if msg.Done {
			m.status = "ready"
			m.streaming = false
			m.streamCancel = nil
			cmds = append(cmds, loadMessagesCmd(m.client, m.activeSessionID()))
			break
		}
		m.assistantDraft += msg.Text
		cmds = append(cmds, waitStreamCmd(m.stream))
	case cancelledMsg:
		if msg.err != nil {
			m.err = msg.err.Error()
			m.status = "cancel failed"
		} else {
			m.status = "cancelled"
		}
		m.streaming = false
		m.streamCancel = nil
		cmds = append(cmds, loadMessagesCmd(m.client, m.activeSessionID()))
	}

	var cmd tea.Cmd
	m.composer, cmd = m.composer.Update(msg)
	cmds = append(cmds, cmd)
	return m, tea.Batch(cmds...)
}

func (m model) View() string {
	if m.width == 0 {
		return "loading"
	}
	sidebarWidth := 28
	if m.width < 88 {
		sidebarWidth = 22
	}
	mainWidth := max(20, m.width-sidebarWidth-3)
	contentHeight := max(8, m.height-5)

	sidebar := panelStyle.Width(sidebarWidth).Height(contentHeight).Render(m.renderSessions(sidebarWidth, contentHeight))
	chat := panelStyle.Width(mainWidth).Height(contentHeight).Render(m.renderChat(mainWidth, contentHeight))

	footer := m.renderFooter(m.width)
	return appStyle.Render(lipgloss.JoinVertical(lipgloss.Left,
		lipgloss.JoinHorizontal(lipgloss.Top, sidebar, chat),
		footer,
	))
}

func (m model) renderSessions(width, height int) string {
	lines := []string{activeStyle.Render("Assistant TUI"), mutedStyle.Render("sessions")}
	limit := max(1, height-4)
	for i, session := range m.sessions {
		prefix := "  "
		style := mutedStyle
		if i == m.sessionIndex {
			prefix = "> "
			style = activeStyle
		}
		name := truncate(session.Name, width-4)
		lines = append(lines, style.Render(prefix+name))
		if len(lines) >= limit {
			break
		}
	}
	if len(m.sessions) == 0 {
		lines = append(lines, mutedStyle.Render("no sessions"))
	}
	return strings.Join(lines, "\n")
}

func (m model) renderChat(width, height int) string {
	var b strings.Builder
	title := "Chat"
	if len(m.sessions) > 0 {
		title = m.sessions[m.sessionIndex].Name
	}
	b.WriteString(activeStyle.Render(truncate(title, width-2)))
	b.WriteString("\n")

	bodyHeight := max(3, height-6)
	body := m.messageLines(width - 2)
	if len(body) > bodyHeight {
		body = body[len(body)-bodyHeight:]
	}
	for _, line := range body {
		b.WriteString(line)
		b.WriteString("\n")
	}
	for i := len(body); i < bodyHeight; i++ {
		b.WriteString("\n")
	}
	if m.err != "" {
		b.WriteString(errorStyle.Render(truncate(m.err, width-2)))
		b.WriteString("\n")
	}
	composer := m.composer
	composer.Width = max(10, width-4)
	b.WriteString(composer.View())
	return b.String()
}

func (m model) messageLines(width int) []string {
	var lines []string
	for _, message := range m.messages {
		label := "user"
		style := userStyle
		if message.Role == "assistant" {
			label = "assistant"
			style = assistantStyle
		}
		lines = append(lines, style.Render(label+":"))
		lines = append(lines, wrap(DisplayText(message.Content), width)...)
		lines = append(lines, "")
	}
	if m.assistantDraft != "" {
		lines = append(lines, assistantStyle.Render("assistant:"))
		lines = append(lines, wrap(m.assistantDraft, width)...)
	}
	if len(lines) == 0 {
		lines = append(lines, mutedStyle.Render("No messages yet. Type and press Enter."))
	}
	return lines
}

func (m model) renderFooter(width int) string {
	usableWidth := max(0, width-8)
	left := fmt.Sprintf("mode=%s status=%s", m.mode, m.status)
	hints := []string{
		"Enter send  Esc cancel  Ctrl+N new  Ctrl+R refresh  Ctrl+S mode  ↑/↓ sessions  Ctrl+Q quit",
		"Enter send  Esc cancel  Ctrl+N new  Ctrl+R refresh  Ctrl+Q quit",
		"Enter send  Ctrl+R refresh  Ctrl+Q quit",
		"Ctrl+Q quit",
	}
	right := hints[len(hints)-1]
	for _, candidate := range hints {
		if lipgloss.Width(left)+lipgloss.Width(candidate)+3 <= usableWidth {
			right = candidate
			break
		}
	}
	if lipgloss.Width(left)+lipgloss.Width(right)+3 > usableWidth {
		left = truncate(left, max(0, usableWidth-lipgloss.Width(right)-3))
	}
	gap := max(1, usableWidth-lipgloss.Width(left)-lipgloss.Width(right))
	return mutedStyle.Render(left + strings.Repeat(" ", gap) + right)
}

func (m model) activeSessionID() string {
	if len(m.sessions) == 0 || m.sessionIndex < 0 || m.sessionIndex >= len(m.sessions) {
		return ""
	}
	return m.sessions[m.sessionIndex].ID
}

func loadSessionsCmd(client *APIClient) tea.Cmd {
	return func() tea.Msg {
		sessions, err := client.ListSessions(context.Background())
		return sessionsLoadedMsg{sessions: sessions, err: err}
	}
}

func retrySessionsCmd(delay time.Duration) tea.Cmd {
	return tea.Tick(delay, func(time.Time) tea.Msg {
		return retrySessionsMsg{}
	})
}

func sessionsRetryDelay(attempt int) time.Duration {
	seconds := min(30, 1+(attempt*2))
	return time.Duration(seconds) * time.Second
}

func createSessionCmd(client *APIClient) tea.Cmd {
	return func() tea.Msg {
		session, err := client.CreateSession(context.Background(), "Cyberdeck")
		return sessionCreatedMsg{session: session, err: err}
	}
}

func loadMessagesCmd(client *APIClient, sessionID string) tea.Cmd {
	return func() tea.Msg {
		if sessionID == "" {
			return messagesLoadedMsg{}
		}
		messages, err := client.LoadMessages(context.Background(), sessionID)
		return messagesLoadedMsg{sessionID: sessionID, messages: messages, err: err}
	}
}

func startChatCmd(client *APIClient, sessionID string, messages []ChatMessage, content MessageContent, mode string) tea.Cmd {
	return func() tea.Msg {
		if err := client.AppendMessage(context.Background(), sessionID, "user", content); err != nil {
			return streamStartedMsg{err: err}
		}
		messages = append([]ChatMessage{}, messages...)
		ctx, cancel := context.WithCancel(context.Background())
		ch := make(chan streamEvent, 8)
		go client.StreamChat(ctx, sessionID, messages, mode, ch)
		return streamStartedMsg{ch: ch, cancel: cancel}
	}
}

func waitStreamCmd(ch <-chan streamEvent) tea.Cmd {
	return func() tea.Msg {
		event, ok := <-ch
		if !ok {
			return streamTickMsg{Done: true}
		}
		return streamTickMsg(event)
	}
}

func cancelCmd(client *APIClient, sessionID string) tea.Cmd {
	return func() tea.Msg {
		return cancelledMsg{err: client.CancelChat(context.Background(), sessionID)}
	}
}

func nextMode(mode string) string {
	switch mode {
	case "fast":
		return "balanced"
	case "balanced":
		return "deep"
	default:
		return "fast"
	}
}

func wrap(text string, width int) []string {
	text = strings.ReplaceAll(text, "\r\n", "\n")
	var lines []string
	for _, raw := range strings.Split(text, "\n") {
		line := strings.TrimRight(raw, " ")
		if line == "" {
			lines = append(lines, "")
			continue
		}
		for lipgloss.Width(line) > width {
			cut := width
			if cut <= 0 || cut > len(line) {
				cut = len(line)
			}
			for cut > 1 && cut < len(line) && line[cut] != ' ' {
				cut--
			}
			if cut <= 1 {
				cut = min(width, len(line))
			}
			lines = append(lines, strings.TrimSpace(line[:cut]))
			line = strings.TrimSpace(line[cut:])
		}
		lines = append(lines, line)
	}
	return lines
}

func truncate(text string, width int) string {
	if width <= 0 || lipgloss.Width(text) <= width {
		return text
	}
	if width <= 1 {
		return "…"
	}
	runes := []rune(text)
	for len(runes) > 0 && lipgloss.Width(string(runes)) > width-1 {
		runes = runes[:len(runes)-1]
	}
	return string(runes) + "…"
}

func min(a, b int) int {
	if a < b {
		return a
	}
	return b
}

func max(a, b int) int {
	if a > b {
		return a
	}
	return b
}
