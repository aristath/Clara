package playbooks

import j "github.com/aristath/go-storage/jsonvalue"

// Only Core's physical promises and timers stay in the host. Admission, wake
// and shutdown decisions travel with this continuation across worker replacement.
func queueState(state, input *Object) *Object {
	if state == nil {
		state = j.New("started", false, "stopping", false, "starting", false, "pumping", false, "pumpingStartedAt", nil, "lastStartError", nil)
	}
	if input.Get("shutdown") == true {
		state.Set("stopping", true)
	}
	command := "none"
	switch input.Get("op") {
	case "start":
		if state.Get("stopping") != true && state.Get("started") != true && state.Get("starting") != true {
			state.Set("starting", true)
			command = "recover"
		}
	case "recovered":
		state.Set("started", true)
		state.Set("starting", false)
		state.Set("lastStartError", nil)
	case "start-error":
		state.Set("starting", false)
		state.Set("lastStartError", input.Get("error"))
	case "pump":
		if state.Get("stopping") != true && state.Get("pumping") != true {
			state.Set("pumping", true)
			state.Set("pumpingStartedAt", input.Get("now"))
			command = "claim"
		}
	case "poll":
		if state.Get("stopping") != true {
			command = "claim"
		}
	case "pump-end":
		state.Set("pumping", false)
		state.Set("pumpingStartedAt", nil)
	case "wake":
		if state.Get("started") == true && state.Get("stopping") != true {
			command = "pump"
		}
	case "stop":
		state.Set("stopping", true)
	case "stopped":
		state.Set("started", false)
	}
	return j.New("state", state, "command", command, "retryDelay", 5000)
}
