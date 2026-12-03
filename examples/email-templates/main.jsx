import { Icon } from "@turnpanel/app-sdk/react";
import { useEffect, useMemo, useRef, useState } from "react";
import { accountCodeEmail, invitationEmail, notificationEmail, testEmail } from "./email-templates.ts";
import "./style.css";

const base = "https://team.example.org";
const inviteLink = `${base}/invite/sample`;
const groups = [
  {
    label: "Account and setup",
    templates: [
      [
        "invitation",
        "Organization invitation",
        "users",
        [
          ["Standard", invitationEmail("Northstar Studio", inviteLink, "sam@example.org", false)],
          [
            "TurnPanel account only",
            invitationEmail("Northstar Studio", inviteLink, "sam@example.org", true),
          ],
          ["Unnamed organization", invitationEmail(null, inviteLink, "sam@example.org", false)],
          ["Unnamed, TurnPanel account only", invitationEmail(null, inviteLink, "sam@example.org", true)],
        ],
      ],
      ["sign-in", "Sign-in code", "lock", accountCodeEmail("483729", "sign-in")],
      ["verify-email", "Email confirmation code", "check-circle", accountCodeEmail("483729", "verify-email")],
      ["test", "Email delivery test", "check-circle", testEmail()],
    ],
  },
  {
    label: "Notifications",
    templates: [
      [
        "needs_you",
        "Needs your attention",
        "alert-circle",
        notificationEmail([
          {
            title: "A job needs your approval",
            body: "The draft release notes are ready for approval.",
            url: `${base}/jobs/sample`,
          },
        ]),
      ],
      [
        "job_finished",
        "Job failed",
        "warning",
        notificationEmail([
          { title: "A job failed", body: "Summarize customer feedback", url: `${base}/jobs/sample` },
        ]),
      ],
      [
        "automation_failed",
        "Automation failed",
        "warning",
        notificationEmail([
          { title: "An automation failed", body: "Weekly metrics report", url: `${base}/jobs/sample` },
        ]),
      ],
      [
        "mention",
        "Mention",
        "message",
        notificationEmail([
          {
            title: "Priya Shah mentioned you",
            body: "Can you review the updated checklist?",
            url: `${base}/jobs/sample`,
          },
        ]),
      ],
      [
        "agent",
        "Agent notification",
        "zap",
        notificationEmail([
          {
            title: "The weekly report is ready",
            body: "The report covers all 24 customer interviews.",
            url: `${base}/jobs/sample`,
          },
        ]),
      ],
      [
        "access",
        "Access change",
        "users",
        notificationEmail([
          { title: "You were added to Product research", body: "Sam Rivera gave you member access." },
        ]),
      ],
      [
        "integration",
        "Integration needs attention",
        "link",
        notificationEmail([
          {
            title: "Reconnect your integration",
            body: "The connection used by Weekly metrics report needs to be authorized again.",
          },
        ]),
      ],
      [
        "system",
        "System update",
        "machine",
        notificationEmail([
          {
            title: "A TurnPanel update is available",
            body: "Open Organization settings to review the update.",
          },
        ]),
      ],
      [
        "security",
        "Security alert",
        "lock",
        notificationEmail([
          {
            title: "A new sign-in to your account",
            body: "Your TurnPanel account was signed in to from a new browser.",
          },
        ]),
      ],
      [
        "batch",
        "Batched notifications",
        "inbox",
        notificationEmail([
          { title: "An automation failed", body: "Weekly metrics report", url: `${base}/jobs/sample-one` },
          { title: "An automation failed", body: "Monthly usage summary", url: `${base}/jobs/sample-two` },
        ]),
      ],
    ],
  },
];
const templates = groups.flatMap((group) =>
  group.templates.map(([id, title, icon, content]) => ({ id, title, icon, content, group: group.label })),
);

function emailMarkup(html) {
  const { body } = new DOMParser().parseFromString(html, "text/html");
  // Preview links are examples. Keep their appearance without navigating away from the app.
  for (const link of body.querySelectorAll("a")) link.removeAttribute("href");
  const heading = body.querySelector("h1");
  if (heading) {
    const title = document.createElement("h3");
    title.style.cssText = heading.style.cssText;
    title.textContent = heading.textContent;
    heading.replaceWith(title);
  }
  return body.innerHTML;
}

export default function App() {
  const [selected, setSelected] = useState(templates[0].id);
  const [variant, setVariant] = useState(0);
  const [query, setQuery] = useState("");
  const [view, setView] = useState("preview");
  const [narrow, setNarrow] = useState(false);
  const [browsing, setBrowsing] = useState(false);
  const search = useRef(null);
  const browse = useRef(null);
  const index = templates.findIndex((template) => template.id === selected);
  const template = templates[index];
  const variants = Array.isArray(template.content) ? template.content : null;
  const message = variants ? variants[variant][1] : template.content;
  const markup = useMemo(() => emailMarkup(message.html), [message.html]);
  const term = query.trim().toLowerCase();
  const matches = templates.filter((item) =>
    `${item.title} ${item.id} ${item.group}`.toLowerCase().includes(term),
  );

  useEffect(() => {
    if (browsing) search.current?.focus();
  }, [browsing]);

  function closeLibrary() {
    if (browsing) {
      setBrowsing(false);
      browse.current?.focus();
    }
  }

  function select(id) {
    setSelected(id);
    setVariant(0);
    closeLibrary();
  }

  return (
    <main className="studio">
      <header className="studio-header">
        <div className="studio-title">
          <span className="tp-icon-tile" data-tone="primary" aria-hidden="true">
            <Icon name="mail" size={24} />
          </span>
          <h1>Email templates</h1>
        </div>
        <button
          className="mobile-browse tp-tonal"
          ref={browse}
          type="button"
          aria-expanded={browsing}
          aria-controls="catalog"
          onClick={() => setBrowsing((value) => !value)}
        >
          <Icon name={browsing ? "x" : "list"} size={16} /> {browsing ? "Close library" : "Browse templates"}
        </button>
      </header>

      <div className="studio-layout">
        <nav
          id="catalog"
          className="catalog"
          data-open={browsing}
          aria-label="Template library"
          onKeyDown={(event) => {
            if (event.key === "Escape") closeLibrary();
          }}
        >
          <div className="catalog-search">
            <Icon name="search" size={16} />
            <input
              ref={search}
              type="search"
              aria-label="Search templates"
              placeholder="Search templates"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
          </div>
          {groups.map((group) => {
            const items = matches.filter((item) => item.group === group.label);
            return (
              items.length > 0 && (
                <section className="catalog-group" key={group.label}>
                  <h2 className="tp-label">{group.label}</h2>
                  <ul>
                    {items.map((item) => (
                      <li key={item.id}>
                        <button
                          type="button"
                          className="tp-ghost template"
                          aria-current={selected === item.id ? "true" : undefined}
                          onClick={() => select(item.id)}
                        >
                          <Icon name={item.icon} size={16} /> <span>{item.title}</span>
                          {selected === item.id && <Icon name="chevron-right" size={16} />}
                        </button>
                      </li>
                    ))}
                  </ul>
                </section>
              )
            );
          })}
          {!matches.length && (
            <div className="tp-empty">
              <Icon name="search" /> <p>No templates match your search.</p>
              <button
                type="button"
                className="tp-tonal"
                onClick={() => {
                  setQuery("");
                  search.current?.focus();
                }}
              >
                Clear search
              </button>
            </div>
          )}
        </nav>

        <section className="detail" aria-labelledby="template-title">
          <div className="detail-heading">
            <div>
              <div className="tp-meta detail-category">{template.group}</div>
              <h2 id="template-title">{template.title}</h2>
            </div>
            <fieldset className="tp-row navigator" aria-label="Navigate between templates">
              <button
                className="tp-icon-button"
                type="button"
                aria-label="Previous template"
                title="Previous template"
                disabled={index === 0}
                onClick={() => select(templates[index - 1].id)}
              >
                <Icon name="chevron-left" />
              </button>
              <button
                className="tp-icon-button"
                type="button"
                aria-label="Next template"
                title="Next template"
                disabled={index === templates.length - 1}
                onClick={() => select(templates[index + 1].id)}
              >
                <Icon name="chevron-right" />
              </button>
            </fieldset>
          </div>

          <div className="toolbar">
            <fieldset className="tp-segmented" aria-label="Email format">
              <button type="button" aria-pressed={view === "preview"} onClick={() => setView("preview")}>
                <Icon name="eye" size={16} /> Preview
              </button>
              <button type="button" aria-pressed={view === "text"} onClick={() => setView("text")}>
                Plain text
              </button>
              <button type="button" aria-pressed={view === "html"} onClick={() => setView("html")}>
                HTML
              </button>
            </fieldset>
            {view === "preview" && (
              <fieldset className="tp-segmented widths" aria-label="Preview width">
                <button
                  type="button"
                  aria-label="Desktop width"
                  title="Desktop width"
                  aria-pressed={!narrow}
                  onClick={() => setNarrow(false)}
                >
                  <Icon name="machine" size={16} />
                </button>
                <button
                  type="button"
                  aria-label="Phone width"
                  title="Phone width"
                  aria-pressed={narrow}
                  onClick={() => setNarrow(true)}
                >
                  <Icon paths={[{ rect: [6, 2, 12, 20, 2] }, "M11 18h2"]} size={16} />
                </button>
              </fieldset>
            )}
          </div>
          {variants && (
            <div className="variant tp-row">
              <label htmlFor="variant">Invitation mode</label>
              <select
                id="variant"
                value={variant}
                onChange={(event) => setVariant(Number(event.target.value))}
              >
                {variants.map(([name], position) => (
                  <option key={name} value={position}>
                    {name}
                  </option>
                ))}
              </select>
            </div>
          )}
          <div className="envelope">
            <dl>
              <dt>Subject</dt>
              <dd>{message.subject}</dd>
            </dl>
            <span className="tp-meta sample">Sample data</span>
          </div>
          {view === "preview" ? (
            <div className="stage">
              <div
                className="email-render"
                data-narrow={narrow}
                dangerouslySetInnerHTML={{ __html: markup }}
              />
            </div>
          ) : (
            <pre className="source">{view === "html" ? message.html : message.text}</pre>
          )}
        </section>
      </div>
    </main>
  );
}
