# Development and deployment hosts

- Develop and run all tests on this workstation in `/home/aristath/clara`.
- `clara.local` is the deployment target. Never run test suites, test-only builds, qualification workloads, or remote test checkouts there unless the user explicitly authorizes that specific exception.
- Deployment may build the committed production revision, restart services, and perform brief live revision, health, asset, and affected-capability checks.
- A request to inspect live Clara authorizes the requested live investigation; it does not move development or automated testing onto the deployment host.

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

# Test purpose and execution

- Keep tests that catch concrete bugs in current behavior, permissions, data integrity, recovery, cancellation, and user interactions.
- Do not add migration replay, retired implementation parity, old-source execution, historical output/hash inventories, or coverage-percentage gates.
- Tests must never run live inference. Use controlled model/provider doubles.
- Complete the change before running the appropriate behavioral checks once. Do not repeat passing suites on commit or deployment. After a failure, correct it and rerun only the affected check.

# Current implementation only

Retain only code, tests, configuration, and supporting artifacts required by the current implementation. Do not retain scaffolding for past migrations, retired implementations, or hypothetical future compatibility.
