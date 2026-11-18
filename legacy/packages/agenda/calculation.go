package agenda

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"os/exec"
	"strings"

	calendar "github.com/aristath/go-calendar"
)

// Calculate isolates the upstream recurrence iterator: cancelling one stalled
// query kills only its calculation, never the stores or other application work.
func (e *Engine) Calculate(ctx context.Context, input []byte, configPath string) ([]byte, error) {
	config, err := calendar.LoadConfig(configPath)
	if err != nil {
		return nil, err
	}
	if int64(len(input)) > config.MaxRequestBytes {
		return nil, errors.New("Calendar request exceeds configured byte safeguard")
	}
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	command := exec.CommandContext(ctx, e.Calculator, configPath)
	command.Stdin = bytes.NewReader(input)
	output := &calculationOutput{limit: config.MaxResponseBytes, cancel: cancel}
	diagnostic := &calculationDiagnostic{}
	command.Stdout, command.Stderr = output, diagnostic
	err = command.Run()
	if output.exceeded {
		return nil, errors.New("Calendar response exceeds configured byte safeguard")
	}
	if ctx.Err() != nil {
		return nil, errors.New("Calendar operation cancelled")
	}
	if err != nil {
		var message struct {
			Error string `json:"error"`
		}
		if json.Unmarshal(diagnostic.Bytes(), &message) == nil && message.Error != "" {
			return nil, errors.New(message.Error)
		}
		if diagnostic.Len() > 0 {
			return nil, errors.New(strings.TrimSpace(diagnostic.String()))
		}
		return nil, err
	}
	return output.Bytes(), nil
}

// Diagnostics retain a bounded tail without interrupting useful calculations.
type calculationDiagnostic struct{ bytes.Buffer }

func (b *calculationDiagnostic) Write(data []byte) (int, error) {
	const limit = 1_048_576
	n := len(data)
	if n >= limit {
		b.Reset()
		data = data[n-limit:]
	} else if extra := b.Len() + n - limit; extra > 0 {
		b.Next(extra)
	}
	_, err := b.Buffer.Write(data)
	return n, err
}

type calculationOutput struct {
	bytes.Buffer
	limit    int64
	cancel   context.CancelFunc
	exceeded bool
}

func (b *calculationOutput) Write(data []byte) (int, error) {
	if int64(b.Len()+len(data)) > b.limit {
		b.exceeded = true
		b.cancel()
		return 0, errors.New("Calendar output exceeds byte safeguard")
	}
	return b.Buffer.Write(data)
}
