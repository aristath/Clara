package domains

import (
	"context"
	"errors"

	process "github.com/aristath/go-process-runtime"
)

// Terminals use the same settings/path owner as other native execution.
func (p *ExecutionProvider) TerminalWorkspace(ctx context.Context, user string) (process.Request, error) {
	if p.effect == nil {
		return process.Request{}, errors.New("Terminal workspace owner is unavailable")
	}
	value, err := p.effect(ctx, "terminalWorkspace", user, nil)
	if err != nil {
		return process.Request{}, err
	}
	path, ok := value.(string)
	if !ok || path == "" {
		return process.Request{}, errors.New("Terminal workspace is unavailable")
	}
	return process.PrepareTerminal(path)
}
