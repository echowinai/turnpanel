# Memory and skills

A space's shared knowledge: **memory** (facts the space keeps) and **skills** (reusable instructions and programs). Both are files in the space folder that any harness can read, with the same tools and rules for every caller (proposal 9.21).

## 1. Files

```
/space/memory/
  MEMORY.md              the index: one line per memory, "- [name](name.md): hook"
  <name>.md              one memory: frontmatter + body (`source` set when it came from a harness, §10)
  archive/<name>.md      an archived memory: kept, never indexed or searched
/space/skills/
  <skill>/
    SKILL.md             Agent Skills format: frontmatter (name, description) + instructions
    scripts/             optional programs the skill uses
    references/          optional reference files
```

A memory file:

```markdown
---
name: release-checklist-owner
description: Who signs off releases, and how to reach them
kind: project          # about-you, preference, project, reference
pinned: false
---
Releases are signed off by the platform lead.

**Why:** …
**How to apply:** …
```

The formats are a public contract, versioned in `packages/api`.

## 2. Writes

- **Through tools:** `memory.save` (create or update by name), `memory.forget`, `skills.edit`. A write checks the caller's rights, refuses content that looks like a secret, keeps `MEMORY.md` in step, re-indexes, and records the change in the audit log.
- **Through files:** a harness may edit the files directly with its own tools. The **watcher** runs the same post-write step (index line, secret check, re-index, audit event, skill revision) for changes it sees, so both paths end in the same state.
- **Secret check:** a memory or skill file containing something that matches a secret pattern (keys, tokens, private keys, values of the space's own secrets) is moved to the space's quarantine (`/space/.system/quarantine/`, not readable by jobs) and the writer is told.

- **History:** `memory.history` reads prior accepted file snapshots. Archive preserves versions and forget removes them.
- **Archive:** The curator preserves archived or explicitly forgotten memory names. `memory.archive` moves a memory to `archive/`, `memory.restore` moves it back (refused when a memory has that name now), and `memory.forget` with `archived` deletes one from the archive. `memory.list` returns the memories with their text, or the archive.
- **Settings** (`memory.settings.get` and `.set`, space admins; `space_settings`): `memory.inject` (default on) decides whether `context.get` gives a job the memory index and pinned memories; `memory.past_job_search` (default on) decides whether agents (anyone but a person in the UI) can search earlier jobs with `jobs.find`; `curator_enabled` is the curator's switch (§6). Turning one off changes nothing on disk.

## 3. Index and search

- `memory_index` and `memory_vectors` in the space database (data-schemas.md §3), rebuilt from the files whenever they change; the files are the truth.
- **Embeddings** from the memory embedding model on the node (models.md §2).
- `memory.search` combines vector similarity with keyword matching on names and descriptions, returning names, descriptions and the paths to read; pinned memories always rank first.
- `context.get` (api.md §7) returns the memory index and pinned memories in one call. Director's own space uses a bounded launch brief instead (director.md §12).

## 4. `skills.edit`

One tool for every change to a skill (proposal 9.22):

```ts
skills.edit({
  skill: string,
  path?: string,                // default "SKILL.md"
  old?: string, new?: string,   // one exact-match replacement (the common case)
  all?: boolean,                // replace every match
  content?: string,             // write a whole file (new file, new skill, rewrite)
  expectedContent?: string | null, // require the exact original text, or an absent file
  patch?: string,               // a unified diff or apply_patch format
  delete?: boolean,
})
```

One call is one revision, all or nothing. An error says what failed and returns the surrounding text. Matching exact text checks replacement edits. A whole-file write with `expectedContent` refuses if the file changed since it was read. The Skills editor uses that check for every text save. `memory.save` takes the same `old`/`new` and `patch` options for long memories.

## 5. Revisions and review

- **Every change is a revision** (`skill_revisions`): who (person, harness, job), when, the patch.
- **Review policy per skill or per space:** `apply` (changes take effect at once) or `propose` (agent changes wait as proposed revisions until a member with Manage applies or rejects them). Changes made by a person directly in the UI always apply.
- Any revision can be rolled back: `skills.history` lists a skill's revisions and `skills.rollback` restores the files as they were at an applied one, as a new revision. `skills.remove` deletes a skill's folder and keeps its revisions.
- **Self-evolving** is the per-skill review policy: on is `apply`, off is `propose`. `skills.configure` (space admins) changes it; a third-party skill nobody has reviewed always waits, so it is shown locked. Skills carry `triggers` (phrases in the front matter, as `triggers: a, b`, `[a, b]` or a list) and a script warning when a script is for a shell the host doesn't have. A skill installed with `skills.install` is marked imported for good; the third-party mark clears on review.
- **Copying to another space** (`skills.copy`, decided 2026-11-01): a person copies a skill, SKILL.md and every bundled file (binary ones too) with its third-party and imported marks, into another space where they may add skills; the server checks that space as it would `skills.edit` there. The copy is independent, recorded as a revision in the other space, and the original is not touched. A name the other space already uses is never overwritten silently: the call answers `conflict` with a free name (`<name>-copy`, then `-copy-2`), and the person chooses `replace` (one revision from the old files to the new) or `keep_both`. Built-in skills aren't copied, as every space has them. On the Skills screen it is "Copy to space" on a skill, listing only the spaces the person can add skills to.
- `skills.install` (space admins) adds a skill from the marketplace or a URL; it's marked as third-party content until a person in the space reviews it.

## 6. The curator and capture

- **Capture:** successful turns only queue learning when the server finds a user correction or a recovered tool failure with a verified result. Direct memory writes bypass the worker. A ten-minute quiet period groups learning by working folder, with a thirty-minute limit on delaying any candidate. The worker merges duplicate evidence and sends one bounded packet at a time per space. Backoff and the queue survive restarts.
- **Skill improvement:** the curator can propose a new shared skill or an update to an existing skill's SKILL.md. It requires an excerpt from the source job as evidence, records the job and event on the revision, and checks that the skill text still matches what the model saw. The worker automatically publishes literal user-authorized prose corrections and uniquely resolvable local Markdown links. Unverified model-generated changes remain unpublished. Runtime failures followed by successes queue evidence even when the assistant does not describe a fix. Those events alone do not authorize publication.
- **Scheduled review:** once per UTC week the worker checks local links to skill references and scripts. Broken references can produce reviewable repairs for existing shared skills. A check with no findings uses no model.
- **Execution:** use the configured signed-in agent or legacy provider model. Maintenance batches run as they become eligible. Token estimates include an output allowance and are recorded for visibility. Job titles use local text heuristics. Space admins can inspect runs in Memory → Settings. The history shows the reason, changes, estimated usage, and input/output usage when reported. Prompt and reply text is available for 30 days. The worker removes expired chat text and keeps run status while the source job exists.
- **Migration:** existing picks, agent accounts, memories, skills, logs and review history stay in place. Pending legacy reviews pass through the new evidence filter. New learned project memories are scoped by working folder; older memories stay shared.
- **Recall:** pi gets relevant memories before each prompt through its extension (harnesses.md §4); other harnesses through `context.get` and `memory.search`.

### Director maintenance

The same queue, worker, retry policy and history cover Director. The curator switch controls both local reviews and model-assisted learning. Paused or disabled Directors skip maintenance. Local reviews require no background agent. Learning from corrections and verified fixes requires the configured background model and waits for 15 quiet minutes after successful turns in Director.

- After 15 minutes of inactivity following automatic edits, consolidate exact duplicates and archive completed commitments. Director marks a verified completion with `Resolved` alone on the first line of a focus note.
- Daily, check job-linked commitments against the owner's delegated jobs. Archive only on verified archival of the linked job or explicit resolution. Idle, missing and inaccessible jobs leave commitments intact.
- Weekly, review duplicates and time-limited focus notes. The first line `Expires YYYY-MM-DD` sets an explicit end date in UTC. Age alone never retires a note.
- Automatic archival applies only to unchanged, unpinned notes created by Director or the curator. Compare kind, description, body and working folder for duplicates. Keep separate commitments distinct. Manual edits and restores protect a note. Record archives in history and audit. Preserve archived and forgotten names against automatic writes.

## 7. Personal and organization memory

v2 memory is per space. A person's preferences that should follow them across spaces live in their profile's **personal notes** (a small file per person per organization, offered to their own jobs through `context.get`, never to others'). Organization-wide reference material is a space that people are members of and whose skills and memory they read through `skills.find` and `memory.search` with that space named.

## 8. Built-in skills

TurnPanel ships `turnpanel-director` (coordination, delegation and ongoing systems, director.md §12), `generative-ui` (interactive responses), `build-apps` (the design language and building guide for apps), `desktop-automation` (member desktop and Chromium workflows), `interactive-terminal` (shared interactive terminals, terminal.md) and `prism-ui` (the Prism Substrate design system, design.md). They live in the server's source (`apps/server/src/skills/builtin/<skill>/`) and reach harnesses by the one path every skill takes: the server writes them into each space's `/space/skills/<skill>/` when the space's skills open, and rewrites them when the shipped text is newer, so native-skill harnesses read the files (§9) and the rest use `skills.find` and `skills.use`. A `.builtin` marker in the folder makes `skills.edit`, `skills.rollback` and `skills.remove` refuse it (it is the same in every space and is restored at the next start); a person who wants a variant writes a skill with another name. The write is a revision (`via: builtin`) like any other change. Agents are pointed at `build-apps` by `context.get` guidance and by the `apps.*` tool descriptions (apps.md §4); the guidance also points at `prism-ui` whenever an agent designs or builds any UI, app, dashboard or webpage.

## 9. Skills in each harness

Every job sees the space's skills, and every harness saves skills in the space, not in a folder of its own (decided 2026-11-03).

**Loading.** At a job's start the adapter points the harness at `/space/skills` (`JobLaunch.skillsDir`) where that harness looks, so a harness with `nativeSkills` lists the space's skills, built-in ones included, and runs one by its `/` name:

| Harness | Where it reads them | How |
|---|---|---|
| Claude Code | `~/.claude/skills` | That folder in the person's home in the space is made a link to `/space/skills`. Claude Code runs with `--setting-sources user`, which keeps a repo's settings out and with them every other skill folder (project, `--add-dir` and plugin skills are named `plugin:skill`), so the user folder is the one that works. |
| Codex | `$CODEX_HOME/skills/space` | A link to `/space/skills` inside Codex's own skills folder, beside the `.system` skills Codex writes there itself (a link of the whole folder would put those in the space). Codex 0.164 doesn't read `~/.agents/skills`. |
| pi | `/space/skills` | `--skill /space/skills`; nothing is linked. Pi runs a skill as `/skill:<name>`, so the adapter sends a message starting with `/<name>` as that when pi lists the skill and has no command of that name. |

The links live in TurnPanel's per-space home, never in the person's repo, and the launcher makes them as the job's user (`ProcessLauncher.linkSkills`: in a VM a short `sh` script through the guest agent, on the host Node's file system with a junction on Windows). A write through a link lands in `/space/skills`, so the watcher makes it a revision (§2) and the next job of every harness has it; a skill added during a job appears in that harness by its next job at the latest. A launcher that can't link leaves the harness to `skills.find` and `skills.use`.

**Saving.** Every job, whatever its harness, is told where skills live (`SKILLS_GUIDANCE`, in the job's starting instructions, in `context.get` guidance for a credential that may call `skills.edit`, and in the `skills.find` and `skills.edit` descriptions): make, change and remove skills with `skills.edit` or by writing `/space/skills/<name>/`, and never in a harness's own folders (`~/.claude/skills` and `.claude/skills`, `~/.codex/skills` and `$CODEX_HOME/skills`, `~/.agents/skills` and `.agents/skills`, pi's `~/.pi/agent/skills`, `$PI_CODING_AGENT_DIR/skills` and `.pi/skills`), including when a harness's own skill-making flow (Codex's `.system` skill-creator and skill-installer) names one.

**Nothing lost.** Before each process launch, harness sync (§10) imports native skills with secret checks, revisions and conflict copies. The launcher only links folders; it never moves unchecked native files into the space. A replaced Claude Code folder is retained beside the link as `skills.old-<time>`. Codex's native skills stay beside its space link. When sync is off, these native skills are kept but not imported. Discovery also reads retained Claude `skills.old-<time>` folders, so turning sync on later imports them.

## 10. Sync from harnesses

Each harness keeps skills and memory of its own outside the space. **Sync from harnesses** (ticket #73) brings them in, so they are in `skills.find` and `memory.search`, every harness's jobs can use them, and skills get revisions. Automatic sync reads native files. A person can explicitly edit or delete a writable native skill in the Skills page, as described in §11. Shared skills reach harnesses through §9, and shared memory is delivered as starting instructions on each process launch, without writing over private native files.

- **Setting** (`harnesses.sync.get` and `.set`, space admins; `space_settings` key `harness_sync`): `skills` and `memory`, each **on by default**; `harnesses`, which harnesses to read from (all known ones until narrowed); `projectInstructions`, off by default. With skills and memory both off nothing is read. It is on the space's Settings, Harnesses section (screens.md §5). New spaces of every kind and edition and untouched existing spaces use these defaults through the same server owner, including API, CLI and tool callers. The old defaults were never written to storage: only `.set` wrote the key, so stored values (including explicit off choices) are preserved. No notification or destructive migration is needed (ticket #159).
- **When it runs:** as each turn of a job starts and ends (`turn.started`, `turn.ended`), for the job's owner's home and the job's working folder; one run per person and space at a time, a turn seen during a run asking for one more afterwards. **Import now** (`harnesses.sync.run`) runs once for the caller: their home, `/work` and the working folders of their last 20 jobs in the space, and answers the summary. In a VM the folders are read through the guest agent as the person's Linux user; in a space on the host, from the host home folder, and links are not followed there (they could lead into TurnPanel's data). Working folders under `/space` are left out: that is the space's own.
- **Linked folders:** a skills folder that is a link (`~/.claude/skills`, linked to `/space/skills` at a job's start, §9) is not read, nor is a link inside one (Codex's `~/.codex/skills/space`), so the space's own skills never come back in. What sync still finds there is what a harness saved before the link, or in a folder TurnPanel doesn't link.
- **Native locations** (`~` is the person's home in the space, `./` a working folder; `apps/server/src/knowledge/harness-sync.ts`):

  | Harness | Skills | Memory |
  | --- | --- | --- |
  | Claude Code | `~/.claude/skills`, `./.claude/skills` | auto-memory `~/.claude/projects/*/memory/*.md` (not its `MEMORY.md` index), `~/.claude/CLAUDE.md`; project `./CLAUDE.md`, `./.claude/CLAUDE.md`, `./CLAUDE.local.md` when chosen |
  | Codex | `~/.codex/skills`, `~/.agents/skills`, `./.agents/skills`, `./.codex/skills` | the memories store `~/.codex/memories_<n>.sqlite` (`raw_memory` of `stage1_outputs`, read from a copy of the file and its write-ahead log, and not read again while its size and time are unchanged), `~/.codex/AGENTS.md`; project `./AGENTS.md` when chosen |
  | Pi | `~/.pi/agent/skills`, `~/.agents/skills`, `./.pi/skills`, `./.agents/skills` | `~/.pi/agent/AGENTS.md` (Pi has no memory store); project `./AGENTS.md` when chosen |
  | OpenCode | `~/.config/opencode/skills`, `./.opencode/skills` | `~/.config/opencode/AGENTS.md`; project `./AGENTS.md` when chosen |
  | Cursor | `~/.cursor/skills`, `./.cursor/skills` | none |
  | Gemini | `~/.gemini/skills`, `./.gemini/skills`, `.agents/skills` | none |
  | Antigravity | `~/.gemini/config/skills`, `~/.gemini/antigravity-cli/skills`, `~/.gemini/skills`, `./.agents/skills`, `./.agent/skills` | none |
  | Grok Build | `~/.grok/skills`, `./.grok/skills` | none |

  A folder two harnesses share (`.agents/skills`) is read once per run.
- **Skills:** each `<name>/SKILL.md` and its text files (up to 200, 256 KiB each, 8 MiB total, 6 levels; hidden, binary and linked files are left out) go to `/space/skills/<name>/` as one applied revision with the author `{ person?, harness, via: "harness-sync", source }` and an `.imported` mark, then the usual post-write step. Hidden folders are skipped during automatic imports. Codex system and installed Claude Code plugin skills appear as read-only sources in the inventory. A name that isn't a valid skill name, a SKILL.md without a description, or one naming another skill is skipped with the reason. **Clashes:** the same files are skipped; a different skill of the same name is imported under a stable `<name>-sync-<hash>` suffix, with its frontmatter name adjusted. Both versions are kept, including clashes with built-in skills, which are never changed. The recorded source and file hash prevent repeated copies after restarts, edits, removal or re-enabling. A skill this sync wrote and nobody has changed since follows the harness's later changes (`updated`); one removed from the space after a sync stays removed.
- **Privacy:** native home instruction and auto-memory files are private unless their frontmatter explicitly says `shareable: true`. Codex raw-memory documents require the same marker. Unmarked private content stays in the harness; it is not written to shared space memory or reports. Project instruction files remain opt-in, and private `CLAUDE.local.md` also requires the shareable marker.
- **Memory:** each fact is saved with `memory.save` semantics and `source` in its frontmatter (`Claude Code: ~/.claude/projects/-work-atlas/memory/prefers-small-prs.md`, `Codex: ~/.codex/memories_1.sqlite (thread <id>)`), which `memory.search` and `memory.list` return. A Claude Code auto-memory file is one memory with its description, and its `type` as the kind (`user` about-you, `feedback` preference, `project`, `reference`). Instruction files and Codex memories are split into facts: each list item and each paragraph, with a code block kept with the fact before it; headings, frontmatter and comments are not facts. User instruction files are preferences, project ones project facts. The name comes from the file or the fact's first words, with `-2` and on when taken. **Duplicates:** a fact whose text (lowercase, without markdown marks) is a memory's, live or archived, or is inside one, is skipped; every fact seen is remembered by hash (`harness_sync.state`), so repeated syncs add nothing and a memory forgotten after a sync isn't brought back.
- **Secrets:** every skill file and whole memory source document gets the secret check (§2) before anything is written; one that matches is not imported and is flagged `secret` with the pattern's name, never the text.
- **Summary:** each run's summary (`harness_sync.last_report`: when, Import now or a turn, counts of imported, skipped and flagged, and up to 200 items with kind, harness, source, name, outcome and reason) shows under the setting. Every Import now, and every turn's run that imported or flagged something, is in the space's activity as `harness_sync.ran` with the counts; each imported memory is a `memory.saved` and each skill a `skill.edited`, with `via: harness-sync`. Imported skills and memories are ordinary ones, reviewed, edited and removed like any other.

- **Memory delivery:** when memory sync and memory injection are on, each process launch receives pinned memories and up to eight matches for the starting request in an 8,000-character block. Agents can retrieve other memories with `memory.search`. Private harness files are never replaced. The sync report and audit record name delivered memories as `exported`. Every harness receives this shared block, including harnesses with no native import locations. Native import remains limited to the supported locations above; others are skipped quietly.

Skills that mention GitHub receive the shared GitHub connection guidance in `skills.use`, after their instructions. This directs agents to the built-in profile connection and safe status tool and forbids collecting a token in chat or configuring credentials manually. The stored skill remains unchanged.


## 11. Skills inventory and editor

- `skills.find` with `includeNative: true` lists the space's shared skills and the caller's native sources, with offset paging. Native rows have an opaque `nativeId`, which `skills.use` and the editing, copy and archive operations take alongside the name. The regular list and slash commands continue to use the shared space skills. Discovery runs for the caller's home, workspace and recent working folders using the existing sync reader and its secret checks. Explicit discovery still works with automatic sync off. A native skill never crosses user boundaries. Organization reference skills remain in the reference space as described in §7.
- The inventory includes known harness command folders, Cursor rules, local SKILL.md references in a project's AGENTS.md, Codex system skills and installed Claude Code plugin skills. System and plugin folders are read only and can be copied into a space. Single-file commands open their original Markdown or configuration file and become a SKILL.md when copied or exported. The page displays both the native source and the shared skill when both are available. Sync status compares the current text to its shared counterpart, and marks when the two changed independently.
- A member with Manage can explicitly edit their writable harness sources through the page. The server checks every file path against the source it discovered for that person. No links are followed. File creates refuse to overwrite existing files and text saves compare the original content. With sync enabled for that harness, an edit to a native skill goes through the existing import and conflict rules. An edit to a shared skill is available through the shared folder and tools in §9. A native deletion removes the named native source and leaves any shared copy in place.
- A shared skill's folder browser uses Files operations for uploads, folders and moves. Moves of a folder within one skill preserve the subtree. Editable text goes through the revision store. The editor validates the skill folder name and the required description (at most 1,024 characters) and flags unresolved relative links into `references/`.
- `skills.export` returns a ZIP containing the selected skill folder and its files. `skills.install` accepts a bounded ZIP or a host folder and preserves the existing review rules. A copied harness skill is independently editable by a member who may add a skill to the destination. Limits cover file count, total bytes and paths, and archives cannot install links or special files.

Director edits shared skills with its person's rights and keeps its own audit attribution. Confirm native edits and folder deletion with the person. Worker tokens retain the space's agent review policy.
