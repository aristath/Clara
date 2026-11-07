package conversations

import "errors"

// Editable media workflows retain their caller's capabilities. This uses the
// same tool authorization snapshot as direct tools, including nested steps.
func (p *toolAccess) authorizePlaybook(playbook *Object) error {
	if p.scope == nil || !IsInnerProfile(str(p.scope.Get("profile"))) {
		return nil
	}
	if runAs := playbook.Get("runAs"); truth(runAs) && runAs != "caller" {
		return errors.New("Inner playbooks must retain Clara as their execution user.")
	}
	var visit func([]any) error
	visit = func(steps []any) error {
		for _, value := range steps {
			step := obj(value)
			switch step.Get("type") {
			case "shell":
				if err := p.authorize("run_shell"); err != nil {
					return err
				}
			case "tool":
				if config := obj(step.Get("config")); config.Has("tool") {
					if err := p.authorize(str(config.Get("tool"))); err != nil {
						return err
					}
				}
			case "orchestrator":
				capabilities := map[string][]string{
					"visual-identity":      {"generate_image", "generate_video"},
					"generate-clara-image": {"generate_image", "edit_image"},
					"generate-clara-video": {"generate_image", "generate_video"},
				}[str(playbook.Get("id"))]
				if len(capabilities) == 0 || !truth(playbook.Get("playbookDir")) || step.Get("file") != "playbook.js" {
					return errors.New("Arbitrary script playbooks are unavailable to the inner voice.")
				}
				allowed := false
				for _, name := range capabilities {
					allowed = allowed || p.allowed(name)
				}
				if !allowed {
					return p.authorize(capabilities[0])
				}
			case "condition":
				if err := visit(arr(step.Get("yes"))); err != nil {
					return err
				}
				if err := visit(arr(step.Get("no"))); err != nil {
					return err
				}
			case "loop", "until":
				if err := visit(arr(step.Get("body"))); err != nil {
					return err
				}
			}
		}
		return nil
	}
	return visit(arr(playbook.Get("steps")))
}
