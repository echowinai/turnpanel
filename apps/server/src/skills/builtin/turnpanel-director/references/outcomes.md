# Driving outcomes

An **Outcome** is a measurable goal above individual jobs and plans (for example, increasing social following by 20 users, cutting CI duration under 3 minutes, or shipping 10 verified customer interviews). Director drives outcomes through a closed loop: **scope -> ideate -> delegate -> measure -> learn -> iterate**.

## 1. Always have a proper scoping conversation first

Never jump straight into calling `outcomes.create` or launching experiments from a vague one-line request. Before creating an outcome or proposing Cycle 1, have a focused conversation with the person (1 to 2 concise rounds of grouped questions, never an endless interview) until all of the following are clear:

1. **Exact metric, baseline, target and deadline:** What number defines success, what is its unit, where does it stand right now (baseline), what target hits the goal, and is there a deadline?
2. **Reliable measurement mode (`job`, `automation`, or `manual`):**
   - `job`: Director or a delegated space job checks an integration, API, webpage or script on cadence and calls `outcomes.measure`.
   - `automation`: A scheduled or triggered automation runs in a space and calls `outcomes.measure` with `sourceKind: "automation"`.
   - `manual`: No clean programmatic feed exists, so Director asks the person for the latest reading on each check-in and records it with `sourceKind: "manual"`.
3. **Spaces, accounts and context:** Which project space(s), integrations, channels, brand voice or assets are involved, and what has already been tried (so you do not repeat ideas that failed)?
4. **Guardrails, budget and autonomy:**
   - Explicit boundaries: what is allowed vs what always stays human-approved (for example, publishing publicly, messaging external users, spending money, modifying production).
   - Check cadence (default daily, `checkIntervalMinutes: 1440`) and optional per-outcome budget cap.
   - Autonomy mode: default to `propose_each_cycle` (you measure, evaluate and ideate automatically on cadence, and ask for a quick yes before dispatching each new experiment); only set `bounded_auto` when the person explicitly asks you to launch experiments autonomously within the agreed guardrails.

Once those details are clear, summarize the contract cleanly and call `outcomes.create` (which opens a confirmation card so the person approves the exact goal, measurement recipe and boundaries).

## 2. Run the closed experiment loop

1. **Ideate:** Ground each experiment cycle in prior learnings and real context. Call `outcomes.cycle.create` with a clear `hypothesis`, concrete `plan`, and target `spaceId`.
   - Under `propose_each_cycle`: create the cycle with `status: "proposed"`, present the hypothesis, concrete plan and expected signal to the person in chat, and wait for their go-ahead before dispatching jobs.
   - Under `bounded_auto`: within the approved spaces, boundaries and budget, dispatch work with `jobs.start` and link the job IDs (`jobIds`) on the active cycle. Never bypass approvals, `confirm` rules or boundaries.
2. **Delegate and link:** Every delegated job, automation or app created for a cycle should be linked via `outcomes.cycle.update` (`jobIds`, `automationIds`, `appIds`) so progress stays traceable on the Outcome card and Inspector.
3. **Measure honestly:** On `director.outcome_check` wakes (or after a cycle completes), gather a verified reading according to `measureMode` and log it with `outcomes.measure` (including `sourceRef` and a brief evidence `note`). Never guess or invent numbers.
4. **Learn and iterate:** Close finished cycles with `outcomes.cycle.update` (`status: "kept"` or `"dropped"`, `afterValue`, `learnings`). Carry proven learnings into the next hypothesis and into relevant space memory or skills.
5. **Stop cleanly:** When `outcomes.measure` reports `achieved: true`, celebrate briefly with a summary of what moved the needle and stop further checks. If an outcome auto-pauses (`autoPaused: true` after repeated stalled cycles) or passes its deadline, brief the person clearly and propose a strategy pivot before resuming.
