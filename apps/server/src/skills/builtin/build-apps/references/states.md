# Every state, every flow

Part of the `build-apps` skill. A finished app is more than its happy path. List the states for each screen in your direction (`product.md`), build each one, and check each one with `apps.test` (seed rows for the populated state, `steps` to reach the others). `apps.test` reports `missing-empty-state` for a data-backed list with no empty state and `missing-error-state` for data that loads or saves with no failure shown.

## The states of a screen

| State | What it looks like | How |
|---|---|---|
| **First run and empty** | A visual anchor (a `lg` icon tile or the object's emoji, or a small SVG illustration in token colours), one sentence that says what will be here and the one action that fills it ("No habits yet. Add the first one you want to keep.") with that action next to it. Optionally a way to load example data. Never a blank area, never "No data". | `tp-empty`; render it only when `!loading && !error && rows.length === 0` |
| **Loading** | A skeleton of the real shape: as many rows as usually fit, at the rows' height, in the place the rows go. The heading, toolbar and inputs are already there. | `tp-skeleton` sized like the content, only while `loading` (the first load), never for `refreshing` |
| **Populated** | The design you planned, with realistic content. | Seed `db/*.sql` with plausible rows |
| **Long and overflowing** | A 120-character title, a name with no spaces, an amount in the millions, 200 rows. Titles truncate on one line (full text in `title` or in details) or wrap to two lines on purpose; numbers never wrap; long lists are searchable and grouped. | `min-width: 0` on the flex child, `overflow: hidden; text-overflow: ellipsis; white-space: nowrap` for one line; `overflow-wrap: anywhere` for user text that may have no spaces |
| **Filtered to nothing** | Different from first run: say what the filter hides and offer to clear it ("No expenses match "taxi". Clear the search"). | A second empty branch keyed on the filter |
| **Error and retry** | Says what failed in plain words, keeps whatever was already on screen, offers the fix ("Couldn't load expenses. Try again"). A failed save keeps the person's input so they can retry. | The hooks return `error` and `reload`; wrap writes in `try`/`catch`; show a `tp-notice` with `data-tone="error"` in one reserved place |
| **Offline or unavailable** | A tool the manifest declares can fail with `unavailable` (it always does in `apps.test`): the rest of the page still works, and the part that needs it says so. | Catch the call; show a quiet line where its result would be |
| **Permission denied** | A call refused with `forbidden` says what the app can't do and why ("This app can't start jobs. Ask an owner to approve it."), never a raw error. | Check `error.code` |
| **Destructive** | Delete, reset, clear: either undo (preferred, for things the app can restore) or a confirmation that names what is lost ("Delete "Morning run" and its 48 check-ins?"). | See "Delete with undo" below |
| **Success feedback** | Quiet and in place: the new row appears where it belongs, a "Saved" status next to the field, a short `tp-notice data-tone="success"` for an action whose result isn't visible. No celebration screens. | `aria-live="polite"` on the place where feedback appears |
| **Busy** | A button that started slow work shows it is working ("Saving") and is disabled until it finishes, so it can't be pressed twice. | `disabled` plus a changed label; same width so nothing jumps |
| **Disabled** | A control that can't be used yet says why, close to it ("Add a name to continue"), instead of only greying out. | `disabled` plus a `tp-meta` line |

## The flows every data app needs

- **Create**: in place, Enter submits, focus returns to the input, the new item is visible right away.
- **Edit**: in place for one field; a details view for several. Escape cancels, Enter or blur saves.
- **Delete**: with undo or a named confirmation, from the row's trailing control or the details view.
- **Details**: anything truncated, and every field that doesn't fit the row, is reachable.
- **Find**: once a list can pass about 15 items, search, a filter for its two or three states and a sort that fits the job, with a count of what is shown.

## Patterns

Error with retry, with the page frame and earlier data kept on screen:

```jsx
const { value: rows = [], loading, error, reload } = useDb("select id, name from habits order by name");

{error ? (
  <div className="tp-notice tp-row" data-tone="error" role="alert">
    <span className="tp-grow">Couldn't load your habits.</span>
    <button type="button" className="tp-ghost" onClick={reload}>Try again</button>
  </div>
) : null}
```

A write that can fail, keeping the person's input:

```jsx
const [problem, setProblem] = useState("");

async function save(name) {
  setProblem("");
  try {
    await turnpanel.db.exec("insert into habits (name) values (?)", [name]);
    setName(""); // only after it worked
  } catch {
    setProblem(`Couldn't add "${name}". Check the name and try again.`);
  }
}
```

Delete with undo: delete at once, keep a copy, and put it back if the person asks within a few seconds.

```jsx
const [removed, setRemoved] = useState(null);

async function remove(habit) {
  try {
    await turnpanel.db.exec("delete from habits where id = ?", [habit.id]);
    setRemoved(habit);
    setTimeout(() => setRemoved((r) => (r === habit ? null : r)), 6000);
  } catch {
    setProblem(`Couldn't delete "${habit.name}".`);
  }
}

async function undo() {
  const habit = removed;
  setRemoved(null);
  await turnpanel.db.exec("insert into habits (id, name, created_at) values (?, ?, ?)", [habit.id, habit.name, habit.created_at]);
}

{removed ? (
  <div className="tp-notice tp-row" aria-live="polite">
    <span className="tp-grow">Deleted "{removed.name}".</span>
    <button type="button" className="tp-ghost" onClick={undo}>Undo</button>
  </div>
) : null}
```

When the deleted thing has dependents (check-ins under a habit), undo must restore them too, or use a confirmation instead. A confirmation is inline (the row turns into "Delete "Morning run"? Delete / Cancel") or a native `<dialog>`, with the destructive button as `tp-danger` and Cancel focused first. Never a dialog on a dialog.

An optimistic toggle: change the screen at once, and put it back with an error if the write fails. With `useDb` the write's `db.changed` brings the true value, so keep only the pending value in state:

```jsx
const [pending, setPending] = useState({}); // id -> value shown while the write is on its way

async function toggle(row) {
  const next = row.done ? 0 : 1;
  setPending((p) => ({ ...p, [row.id]: next }));
  try {
    await turnpanel.db.exec("update tasks set done = ? where id = ?", [next, row.id]);
  } catch {
    setProblem(`Couldn't update "${row.title}".`);
  } finally {
    setPending(({ [row.id]: _, ...rest }) => rest);
  }
}
// In the row: checked={Boolean(row.id in pending ? pending[row.id] : row.done)}
```

Reserve the place where notices appear (one `div` with `aria-live="polite"` above or below the list), so a message appearing or going away moves as little as possible, and never show two notices for one event.
