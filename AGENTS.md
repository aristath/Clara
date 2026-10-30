# Deployment scope and stopping condition

For requests such as "push and deploy":

- Push the committed revision, build it on the requested host, and restart the correct service.
- Perform one brief verification of the running revision, health, and affected capability. Include any required served-asset check in that same verification.
- Stop and report the result as soon as those checks pass.
- Do not investigate unrelated code, rerun broad test suites, or add extra probes after successful verification.
- A failure in a checking script is not evidence of a product failure. Keep any correction minimal and rerun only the failed check.
- Expand the investigation only when there is concrete evidence that the deployment failed.
- Preserve unrelated concurrent edits; work directly on `main` without worktrees or feature branches.

# Durability and recovery

The project-wide [durability and recovery rule](.cursor/rules/durability.mdc) applies to all Clara code and all implementation and review work. Durability, automatic recovery, and continuing useful work take priority over strict validation and failing fast. Read and follow that rule when implementing or reviewing changes.
