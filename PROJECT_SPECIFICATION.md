# Tech Debt Night Crew

**An autonomous, crash-resilient AI engineering team for overnight technical debt reduction.**

## 1. Project Overview

Tech Debt Night Crew is a multi-agent engineering system that continuously monitors a software repository, identifies technical debt, prioritizes actionable issues, implements safe fixes, and verifies the results.

The system is designed to operate unattended for at least six hours.

It uses:

- **Omega:** Agent orchestration, workflow coordination, persistence, scheduling, and recovery.
- **Tirion:** Coding agent responsible for implementing approved fixes.
- **SonarQube Cloud:** Static code analysis, issue detection, and quality gate verification.
- **Git and GitHub:** Version control, isolated fix branches, and delivery of verified changes.

The system must not simply generate suggested fixes. It must execute a controlled engineering workflow and maintain evidence of what happened.

## 2. Problem Statement

Software repositories accumulate technical debt through:

- Bugs and potential bugs.
- Code smells and maintainability issues.
- Security hotspots requiring review.
- Duplicated or unnecessarily complex code.
- Poor test coverage and fragile implementations.

Developers often spend significant time repeatedly identifying, understanding, fixing, testing, and verifying these issues.

Tech Debt Night Crew automates this repetitive engineering workflow while preserving human oversight for risky changes.

## 3. Primary Objective

Build an autonomous agent team that can:

1. Inspect a configured Git repository.
2. Retrieve and analyze SonarQube findings.
3. Prioritize issues based on severity, impact, complexity, and fixability.
4. Delegate appropriate issues to Tirion.
5. Implement fixes in isolated branches.
6. Run relevant tests and code-quality checks.
7. Recheck SonarQube findings.
8. Record verified outcomes.
9. Continue processing work over a six-hour unattended session.
10. Recover its workflow after process interruption or restart.

## 4. Agent Architecture

The system will contain five logical roles.

### 4.1 Scout Agent

**Responsibility:** Repository inspection and issue discovery.

Tasks:

- Inspect repository structure and language.
- Identify available test and build commands.
- Retrieve SonarQube issue information.
- Collect relevant source files and issue context.
- Detect previously processed issues.
- Maintain an updated issue inventory.

Output:

- Structured issue records.
- Repository metadata.
- Updated discovery timestamp.

### 4.2 Planner Agent

**Responsibility:** Decide which issues should be addressed and in what order.

Tasks:

- Evaluate discovered issues.
- Assign priority.
- Assess fix complexity and risk.
- Identify dependencies between issues.
- Reject issues that lack sufficient context.
- Create an actionable work item for the coding worker.

Initial prioritization:

| Priority | Criteria                                                     |
| -------- | ------------------------------------------------------------ |
| Critical | High-impact bugs or security-related findings                |
| High     | Significant reliability or maintainability problems          |
| Medium   | Straightforward code smells and maintainability improvements |
| Low      | Cosmetic or low-impact improvements                          |

The system must distinguish security hotspots from confirmed vulnerabilities. It must not automatically change security-sensitive code without adequate review.

### 4.3 Coding Worker: Tirion

**Responsibility:** Implement selected fixes.

Tasks:

- Receive a structured work item.
- Inspect the relevant code and surrounding dependencies.
- Understand the expected behaviour.
- Implement the smallest reasonable fix.
- Add or update tests when appropriate.
- Explain the modifications.
- Return changed files and execution results.

Rules:

- Work only in the designated repository workspace.
- Never commit directly to the main branch.
- Never modify unrelated files.
- Never bypass failing tests.
- Never weaken or remove existing quality checks just to achieve a passing result.

Tirion must be invoked as a coding worker by the Omega workflow rather than functioning as an unrelated manual coding session.

### 4.4 Verification Agent

**Responsibility:** Determine whether a proposed fix is actually correct.

Tasks:

- Inspect the changes.
- Check that the changes correspond to the original issue.
- Run relevant tests.
- Run build or lint checks where available.
- Trigger or inspect a fresh SonarQube analysis.
- Compare the original finding with the new analysis.
- Check for newly introduced issues.

A fix is not successful merely because Tirion reports completion.

A fix is successful only when its verification conditions are satisfied.

Possible outcomes:

- VERIFIED
- FAILED_TESTS
- NEW_ISSUES
- ISSUE_NOT_RESOLVED
- NEEDS_HUMAN_REVIEW

### 4.5 Supervisor Agent

**Responsibility:** Coordinate the entire overnight operation.

Tasks:

- Start and coordinate agents.
- Maintain the execution queue.
- Track agent status.
- Enforce retry limits.
- Save checkpoints.
- Detect incomplete work.
- Recover unfinished work after restart.
- Schedule subsequent discovery cycles.
- Monitor the six-hour execution window.
- Generate the final morning report.

The Supervisor must not mark unfinished work as completed.

## 5. Core Workflow

The expected workflow is:

1. Initialize or resume the overnight session.
2. Load saved progress and execution history.
3. Inspect repository status.
4. Discover new SonarQube findings.
5. Remove already-resolved or previously rejected items from the actionable queue.
6. Prioritize remaining issues.
7. Select an eligible issue.
8. Create an isolated Git branch.
9. Delegate the fix to Tirion.
10. Run verification.
11. If verification fails, record the failure and apply bounded retry logic.
12. If verification succeeds, commit the fix to the working branch.
13. Record the outcome and evidence.
14. Return to discovery and process the next issue.
15. Periodically recheck the repository for newly introduced findings.
16. Continue until the configured six-hour session ends.
17. Generate a final report.

The system must not repeatedly attempt an issue that has already failed its retry limit.

## 6. Six-Hour Execution Model

A six-hour run must be a genuine autonomous operation, not a single execution followed by an artificial sleep.

The system will use a recurring work cycle:

**Discover → Prioritize → Fix → Verify → Record → Repeat**

During periods with no actionable issues:

- Wait using a configurable polling interval.
- Check for newly available SonarQube findings.
- Check repository status.
- Resume work when new actionable findings appear.

The system must maintain its execution loop until the configured runtime expires or an explicit safety condition stops it.

Required runtime evidence:

- Session start timestamp.
- Session end timestamp.
- Individual cycle timestamps.
- Agent activity timestamps.
- Work-item status changes.
- Verification outcomes.
- Retry and recovery events.
- Final execution summary.

The system must not claim six hours of operation based only on a configured duration. The actual recorded runtime must demonstrate it.

## 7. Persistent State and Memory

The workflow must survive unexpected process termination.

Persistent state must be saved outside temporary agent memory.

The initial implementation should use a durable local state store, such as SQLite or atomic JSON checkpoint files, with Omega Memory integrated where appropriate.

Required state:

- Session ID.
- Session start and end time.
- Current execution phase.
- Repository identity and branch.
- Discovered issue inventory.
- Work queue.
- Issue status.
- Agent execution status.
- Retry counters.
- Tirion task results.
- Verification results.
- Last successful checkpoint.
- Last discovery timestamp.

Possible issue statuses:

- DISCOVERED
- PRIORITIZED
- IN_PROGRESS
- FIX_PENDING
- VERIFYING
- VERIFIED
- FAILED
- NEEDS_HUMAN_REVIEW

State transitions must be explicit and validated.

### Recovery requirements

After a restart:

1. Load the most recent valid checkpoint.
2. Identify work that was interrupted.
3. Inspect the Git working tree.
4. Check whether a commit or fix was already completed.
5. Reconcile persisted state with actual repository state.
6. Resume from the last safe step.

The system must not blindly repeat a coding operation because its completion status was not saved.

Checkpoint updates must be atomic or otherwise protected against partial writes.

## 8. Logging and Auditability

Every important action must generate a timestamped log entry.

Logs must be stored in:

`runs/<session-id>/`

Each session should contain:

- `events.jsonl`: Chronological execution events.
- `summary.json`: Machine-readable execution summary.
- `report.md`: Human-readable morning report.
- `checkpoint.json`: Latest recoverable state.

Each event should include:

- Timestamp in ISO 8601 format.
- Session ID.
- Agent or component name.
- Event type.
- Work-item ID, where applicable.
- Execution status.
- Relevant output or error information.

Secrets, API keys, and sensitive environment values must never be written to logs.

Logs should be append-only during execution.

## 9. Safety and Execution Boundaries

Autonomous execution must not mean unrestricted execution.

The system must enforce the following:

- No direct commits to main.
- No automatic merging into main.
- No force pushes.
- No deletion of unrelated repository files.
- No modification of credentials or environment secrets.
- No unrestricted shell execution outside the designated workspace.
- No bypassing tests or quality gates.
- No automatic fixes to high-risk security-sensitive findings.
- No infinite retries.
- No claiming success without verification.

Changes must be committed to an isolated branch only after successful verification.

Human approval is required before merging or deploying changes.

## 10. SonarQube Cloud Integration

SonarQube Cloud is the source of code-quality findings and the final quality gate.

Integration responsibilities:

1. Connect the project repository to SonarQube Cloud.
2. Configure project identification and authentication securely.
3. Run static analysis.
4. Retrieve issue information.
5. Track issue status and analysis results.
6. Trigger or inspect new analysis after code changes.
7. Verify whether the relevant issues have been resolved.
8. Track the quality gate status.

The Night Crew must not manipulate SonarQube configuration or suppress findings simply to make the quality gate pass.

The project's own public GitHub repository must also have a passing quality gate on its main branch for submission.

## 11. Git and GitHub Strategy

The project will use a public GitHub repository.

Proposed branch strategy:

- `main`: Stable, submission-ready code.
- `nightcrew/<session-id>`: Changes generated during an overnight session.
- Optional individual work branches for isolated fixes.

All work must be recoverable through Git history and persistent execution records.

The system should generate a report and leave verified changes ready for human review.

Automatic merging is outside the MVP.

## 12. Technology Stack

| Component         | Technology                        |
| ----------------- | --------------------------------- |
| Runtime           | Node.js 22.18+                    |
| Language          | TypeScript                        |
| Orchestration     | Omega                             |
| Coding worker     | Tirion                            |
| Code analysis     | SonarQube Cloud                   |
| Persistence       | SQLite / durable checkpoint files |
| Agent memory      | Omega Memory                      |
| Version control   | Git                               |
| Remote repository | GitHub                            |
| Sandbox           | Docker                            |
| Logging           | JSONL + Markdown                  |

Required Omega packages from the hackathon instructions:

- `@future-agi/omega-core`
- `@future-agi/omega-sdk`
- `@future-agi/omega-memory`

Package APIs must be checked against the installed versions and official examples before implementation. Do not invent API names or assume that the generated starter already provides these integrations.

## 13. MVP Scope

The first working version must support:

1. One configured target repository.
2. SonarQube Cloud issue discovery.
3. Issue prioritization.
4. At least two cooperating Omega agent roles.
5. Tirion coding-worker integration.
6. Isolated fix branches.
7. Test execution.
8. SonarQube re-verification.
9. Durable checkpointing.
10. Timestamped logs.
11. Process restart and recovery.
12. Six-hour unattended execution.
13. Morning report generation.

The initial version should prioritize a small set of safe, reproducible fixes rather than attempting to repair every possible issue.

## 14. Explicit Non-Goals

The MVP will not:

- Replace a human software engineer.
- Autonomously merge or deploy code.
- Fix every category of security vulnerability.
- Support multiple repositories simultaneously.
- Guarantee that every SonarQube finding can be automatically resolved.
- Introduce unnecessary multi-agent complexity.
- Use artificial activity to simulate six hours of work.

## 15. Acceptance Criteria

The project is considered complete only when the following conditions are demonstrated.

### Functional

- Agents can discover and prioritize repository issues.
- Tirion can implement an eligible fix.
- Verification can distinguish successful and unsuccessful fixes.
- The system can process multiple work items.

### Reliability

- Progress is persisted.
- A terminated process can restart.
- Interrupted tasks are reconciled before being retried.
- Duplicate commits and false completion states are prevented.

### Runtime

- An unattended execution lasts at least six hours.
- The system continues discovering and processing work.
- All important actions are timestamped.

### Quality

- The project builds and tests successfully.
- SonarQube analysis is integrated.
- The public project's main branch passes its quality gate.
- Fixes do not bypass quality checks.

### Demonstration

- Show the agents coordinating.
- Show Tirion implementing a real fix.
- Show SonarQube verification.
- Interrupt the running process.
- Restart the process.
- Demonstrate recovery from saved progress.
- Present the morning report and six-hour logs.

## 16. Development Phases

**Phase 1: Foundation**

- Inspect and understand the Omega starter.
- Configure packages and project structure.
- Establish environment variables.
- Connect GitHub and SonarQube Cloud.

**Phase 2: Agent Team**

- Implement the Supervisor.
- Implement Scout and Planner.
- Integrate Tirion as the coding worker.
- Implement Verification.

**Phase 3: Persistence and Recovery**

- Add durable state.
- Add checkpointing.
- Add timestamped logs.
- Implement restart reconciliation.

**Phase 4: End-to-End Workflow**

- Discover real issues.
- Implement and verify fixes.
- Record outcomes.
- Generate the morning report.

**Phase 5: Reliability Testing**

- Test failed tasks.
- Test retries.
- Test interrupted executions.
- Perform the pull-the-plug recovery demonstration.

**Phase 6: Overnight Run and Submission**

- Configure the six-hour session.
- Execute and record the run.
- Verify the final GitHub and SonarQube status.
- Prepare the demonstration video and submission materials.

---

**Core engineering principle:**

A coding agent saying "fixed" is not proof of a fix.

A verified change, supported by tests, fresh static analysis, durable execution records, and recoverable state, is proof that the system made progress.
