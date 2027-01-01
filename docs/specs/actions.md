# Actions: places and dialogs anyone can point at

**Desktop transition.** desktop.open opens the member desktop in sandboxed spaces. Omit it from actions for Computer and other host spaces and reject attempts to run it there. Retire jobs.browser and browser.open.


An **action** is one thing a person can do in TurnPanel's window: go to a page (a space's files, Settings, the member's desktop) or open a dialog (New space, Invite someone). Actions are registered once, and every surface reads the same registry: the command palette lists them, an agent shows one as a button in its reply, and jobs, programs, apps and the CLI ask the person's open window to do one. Decided 2026-11-01, so an agent can answer "let's create a space" with a button that opens the New space dialog, and so the palette's list of pages and actions stops being a second, hand-kept copy.

## 1. The registry

`packages/api/src/actions.ts` is the one list (like the tool registry, api.md §5, and beside it). Each action has:

| Field | Meaning |
|---|---|
| `id` | `<area>.<verb>` in camelCase parts (`spaces.new`, `files.open`). Stable once shipped |
| `label` | Short, for a palette row or a button with no label of its own |
| `description` | One sentence for agents: what the person sees |
| `icon` | One of a fixed set of names the UI draws (`ACTION_ICONS`) |
| `params` | A zod object of **flat strings** (strings and enums), so tag attributes and a link's query string carry them unchanged. `spaceId` is a param exactly when the action works in a space (`space: true`), and may be left out for the current space |
| `kind` | `navigate` (a page) or `dialog` (something over the current page) |
| `needs` | The registry tool the person must be allowed to call, with `{}` as input, for the action to make sense: `jobs.new` needs `jobs.start`, `spaces.new` needs `spaces.create`. The broker decides it (api.md §5); there is no second access model. Absent: anyone signed in |
| `remote` | Whether agents, programs and apps may offer it. Actions that only change this window (theme, side columns, the quick terminal), end the session, or replay onboarding are the person's own: the palette and shortcuts run them, `actions.list` leaves them out and `actions.run` refuses them |
| `path` | The page it goes to, built from its params and space. A dialog with no page of its own has none; its **link** is `/?action=<id>&<params>`, which the UI runs on arrival and then drops from the address |

`checkAction(id, params)` says whether an id exists and its params fit (no unknown params), with the reason in words. `actionLink(action, params, currentSpace)` gives the address that does it. A test checks that every action's `needs` is a registry tool, every param is a string, and every action has a link once its space is known; a UI test checks that every page an action names is a route.

### The first actions

| Id | Does | Params |
|---|---|---|
| `home.open` | Home | |
| `spaces.new` | The New space dialog (admins) | |
| `settings.open` | Settings, on a page | `section?`: `profile`, `notifications`, `chat`, `device`, `account`, `remote`, `organization`, `signing-in`, `people`, `models`, `keys`, `email`, `privacy`, `updates`, `resources`, `health`, `developer`, `audit`, `director` |
| `people.invite` | Settings, People with the Invite dialog open | |
| `people.open` | A person's profile | `personId` |
| `activity.all` | Activity across spaces | |
| `inbox.all` | The inbox across spaces (notifications.md §3a) | |
| `spaces.open` | A space, on its jobs | `spaceId?` |
| `jobs.new` | A new job, the composer holding `prompt` | `spaceId?`, `prompt?` |
| `jobs.all` | All of the space's jobs | `spaceId?` |
| `jobs.open` | A job | `spaceId?`, `jobId` |
| `apps.open` | The space's apps, or one app's page | `spaceId?`, `appId?` |
| `files.open` | Files, at folder or file `path` or `file` | `spaceId?`, `path?`, `file?` |
| `desktop.open` | The member’s live desktop | `spaceId?` |
| `terminal.open` | The space's terminal page | `spaceId?` |
| `memory.open` | Memory, on a tab | `spaceId?`, `tab?`: `memories`, `archived`, `settings` |
| `skills.open` | Skills | `spaceId?` |
| `automations.open` | Automations, or one automation | `spaceId?`, `automationId?` |
| `automations.new` | The New automation form | `spaceId?` |
| `inbox.open` | The space's inbox | `spaceId?` |
| `activity.open` | The space's activity | `spaceId?` |
| `director.voice` | Start local voice directly on a gesture in this window. Explain microphone use on first start. No remote activation. | |
| `director.open` | The person's Director page (director.md §11). Needs `director.get` | |
| `ports.open` | The space's Ports, with one forward's controls (sharing, a request to answer) in view when `port` is given (ticket #140) | `spaceId?`, `port?` |
| `spaces.settings` | Space settings, on a page | `spaceId?`, `section?`: the space settings pages (screens.md §5) |
| `integrations.open` | The space's integrations, or one connection | `spaceId?`, `connectionId?` |
| `integrations.connect` | The form that connects a service, for one catalogue entry if given, so the person types any key themselves. `service` `custom` opens the custom server form, filled in with the rest (integrations.md §5) | `spaceId?`, `service?`, `url?`, `transport?`, `name?`, `header?`, `owner?` |
| `shortcuts.show` | The keyboard shortcuts sheet | |
| `panel.toggle`, `recents.toggle`, `terminal.toggle`, `theme.toggle`, `session.signOut`, `setup.replay` | This window only (`remote: false`) | |

Action ids are their own namespace: `files.open` the action shows the Files page, while `files.open` the tool opens a file with the computer's own app or returns a Files link for a folder. The action and its deep link resolve the requested path on arrival, so both parameters accept folders.

## 2. In the UI

- **One handler per action** (`apps/ui/src/actions/handlers.ts`): a map typed `{ [Id in ActionId]: Handler<Id> }`, so an action without a handler fails the typecheck. A page action navigates to its link; a dialog action opens its dialog (New space is the frame's, Invite opens on Settings, People with `?invite=1`). The signed-in frame provides the runner (`ActionsContext`): it checks the action, the person's rights (the tools the server lists for them and their role, as for any control), and runs the handler, so the palette, a transcript button, a link and a delivered action all take the same path.
- **The command palette** (Cmd/Ctrl+K or Cmd/Ctrl+P) includes registry actions that need no params beyond the space. Settings actions appear once per accessible section. It also finds visible jobs, spaces and enabled apps, skills and live terminals in the current space, and files from accessible listings for the current space, working folder and recently visited file folders. Cmd/Ctrl+K adds results from conversation message search.
- The signed-in shell loads the palette up front and focuses its input without waiting for results. It warms job, app and history queries in the background, updates them from live events where available, and revalidates periodically. A per-person browser snapshot of recent jobs, apps and search history supplies the first results after reload, using the current accessible spaces. The client ranks local matches as you type and merges debounced conversation search results when they arrive.
- With text, the palette ranks matches across types. Exact names come first. Fuzzy match quality gains weight as the query grows, with smaller boosts for recent and frequent opens, the current space and work, pinned jobs, and jobs that are running or need the person. Without text, it shows up to five Recent jobs, five Spaces, three Apps and six Actions (including settings and other page links).
- Search history keeps up to 512 opens from the last 90 days, with the item type, identifier, space when applicable and time. It uses a 14-day half-life. The server stores it privately per person and the client scores current accessible candidates. Settings > Profile > **Clear search history** resets the history across devices.
- **Links:** `/?action=<id>&…` runs the action once the frame is up, then the address loses those params.

## 3. Buttons from agents

An agent writes a tag in its reply (surfaces.md §1):

```
<action id="spaces.new" label="Create a space" />
<action id="files.open" file="/work/report.pdf">Show the report</action>
<action id="settings.open" params='{"section": "people"}' />
```

Params are attributes (any name but `id`, `label` and `params`), or one JSON object in `params` (single quotes around it); attributes win. The label is the `label` attribute, else the text between the tags, else the action's own label. The button is v1's compact tinted chip, like a file, link or page button, with the action's icon; consecutive buttons share a row. Clicking it runs the action in this window. An unknown id, params that don't fit, an action the person can't use, or a window-only action renders as the same chip, dimmed and inert, with the reason as its tooltip. In a `ui.show` surface the same button is a `button` unit with `run: { id, params? }`.

Every job is told about the tag and how to find ids (`ACTIONS_GUIDANCE` in `apps/server/src/agent/guidance.ts`, given when the job may call `actions.list`).

## 4. Doing an action from outside the window

Two registry tools (api.md §7), exposed to sessions, keys, jobs, runs and apps (an app needs `tools:actions.run` or `tools:actions.list` in its manifest, apps.md §3), and so to MCP (`actions_list`, `actions_run`), the CLI (`turnpanel actions list`, `turnpanel actions run <id> ['{params}']`, cli.md §2) and the App SDK:

- `actions.list { search? }` → `{ items: { id, label, description, icon, kind, space, params }[] }`, `params` as JSON Schema. Only `remote` actions whose `needs` the person passes, in the caller's own space when the action works in one.
- `actions.run { id, params?, personId? }` → `{ delivered, windows, link, url?, message }`.
  - Access is `self`: a job, run, key or app acts only for its own person, and a `personId` other than theirs is refused (`forbidden`). A run with no person (an automation that runs as the space) can't call it.
  - The action is checked (`not_found` for an unknown id, `invalid_input` for params that don't fit, with a pointer to `actions.list`), `remote` must be set, and the broker must allow its `needs` for the person, as their own window would be (`forbidden` otherwise). A space action takes the caller's implied space when `spaceId` is left out; with no space at all it is `invalid_input`.
  - **Delivery:** an `action.run` event on the person's own stream topic `actions:<personId>` (api.md §4): `{ type: "action.run", requestId, id, params, from: { caller, spaceId?, jobId?, appId? } }`. Only that person may subscribe. Each of their windows that is showing (the page is visible) does it and says so in a toast ("Opened by a job: New space"); hidden windows ignore it.
  - `windows` is how many of the person's windows were subscribed on this node; `delivered` is whether any was. With none, the result says so and carries `link` (the action's address) and `url` (the same with the organization's public address, reaching.md §3.1, when known), for the caller to show the person instead.
  - It is audited like any tool call (`tool.called`, with `id` as the only input recorded).

## 5. Platforms and limits

Actions are pages and dialogs of the web UI, so they behave the same on macOS, Linux and Windows, in a browser tab, an installed app window and the desktop shell. Delivery reaches windows connected to the node that served the call; in a cluster a window connected to another node is not reached yet, and the caller gets the link.

### GitHub settings alias (ticket #168)

`checkAction` resolves `settings.open` with section `github` to the existing `integrations.open` action. This keeps the same space resolution and access check for job buttons and `actions.run`, rather than sending a job in one space to another space's accounts. Direct `/settings/github` addresses use the browser's remembered last space (as Home does), falling back only when no remembered space is accessible.

`jobs.move { spaceId?, jobId }` opens the job's Move to space dialog. It needs `jobs.move` access and has a
job-page link with `?move=1`, so links and palette actions reach the same dialog as the job menus.
