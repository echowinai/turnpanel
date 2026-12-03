# Image-first app releases

Ticket #149 replaces a manual image release with an ordered dependency of every app release, nightly, beta and stable. `release.yml` calls `base-image.yml` before either app build can start. A failed image build, smoke, signing, public availability check stops that dependency and blocks app publication. App channel manifests are still written last, after artifact availability checks.

## Inputs and paths

`config/base-image.json` is the sole image-input policy. It includes the recipe, guest agent, CLI, pi extension, the API, edition and config packages bundled by the CLI, workspace dependency manifests and TypeScript build settings. The lockfile conservatively rebuilds on dependency changes. Both supported architectures use the same ext4 image for Linux containers and libkrun VMs.

The Development board's flag is supplied by ticket jobs. Compute it from this policy before reporting progress, rather than maintaining a second hard-coded list:

```sh
node scripts/base-image-release.mjs flag $(git diff --name-only origin/main...HEAD)
```

External board dispatchers must invoke this command from their repository checkout; the board stores the resulting boolean rather than owning a second path list.

Normal runs compare the released commit with `v2/base-images/latest/release.json`'s commit, **not** the previous app tag. Storage reads use CI credentials and distinguish absent objects from storage failures. Missing tracked metadata bootstraps a fresh release; it never guesses which source produced an old manual image. `force_base_image` rebuilds unchanged inputs. A completed image for the exact commit wins even over force, so retries remain idempotent.

## Publication and recovery

Versions follow `base-<UTC year>.<month>.<n>`. CI reserves the next number past both existing `base-*` tags and every version already under `v2/base-images/` (images published by hand before tagging began have no tag), with a lightweight git tag pointing at the released commit. The tag is a reservation, not proof of publication. A retry reuses the reservation and any architecture already published from the same commit; a tag or manifest that another commit owns is a collision, never reused or overwritten. Completed metadata at `commits/<sha>.json` permits a full retry without rebuilding.

The reusable workflow builds both architectures natively with the existing chroot builder. Before uploading, `scripts/smoke-base-image.mjs` boots the actual read-only ext4 in isolated Linux namespaces through the supported container bring-up. It checks the authenticated guest protocol, `system.hello`, idempotent `users.ensure` for two users, the bundled CLI and cross-user writes in shared `/work`. It uses real uid switching and the same overlay setup as a space. This does not replace hardware-specific macOS/libkrun coverage in the existing VM tests.

Each architecture publishes immutable signed manifests and image assets, with `latest` deferred. Only after both succeed does the completion job validate their version, source commit, signature and public asset availability. It writes versioned release metadata with the source commit, image-related changelog, security flag, changed paths, previous version and Actions run URL, then advances latest and writes the commit index. All previously published versions stay available, exceeding the policy's five previous versions minimum, because older app pins may still use them. Do not configure bucket lifecycle deletion on versioned images or commit indexes.

Release metadata and the image manifests carry the security flag for #75. The prompt's short notes are limited to 280 characters; the complete image changelog is retained in release metadata and app notes. `security_base_image` explicitly marks critical/security updates.

The app's generated official-build config stores `baseImageVersion`. Both first download and availability checks resolve that immutable version. On an app upgrade the node fetches the selected base for new spaces while existing spaces retain their recorded versions and offer the existing update flow. Explicit local image files and air-gapped installs keep their existing behavior. Server and desktop channel manifests include `baseImage`, and their notes include the version and changelog.

## CI configuration

Existing CI secrets: `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `TURNPANEL_RELEASE_SIGNING_KEY`, plus the app signing secrets. Existing public variables: `R2_BUCKET`, `R2_PUBLIC_BASE_URL`, `TURNPANEL_RELEASE_KEY_ID`, `TURNPANEL_RELEASE_PUBLIC_KEYS` and app update settings. GitHub's workflow token needs contents write permission to reserve image tags. No registry credential is accepted in an input or logged.


## Rollback

Dispatch Release with `base_image_version` set to a previously completed version, such as `base-2026.11.3`. CI verifies both immutable manifests and assets, embeds that pin in a new app version and publishes its feeds normally. This does not move the global latest-image pointer backwards. Existing spaces retain their current image until explicitly changed; node-local previous images stay available for space rollback. Never replace bytes under an existing version.

## Validation evidence

Local behavioral tests cover changed inputs, unchanged inputs, forced releases, initial publication, monthly versioning, commit reuse, missing/mismatched architectures, unavailable assets, deferred latest and runtime pin resolution. The full repository build, type check, lint and test results are reported with the candidate commit.

Live release evidence should include: one run with changed image inputs and one unchanged-input run. Their summaries show the app version, image version, rebuild reason and changed paths. A release's versioned `release.json` records its rebuilt run URL. GitHub cannot access the Development board, so CI does not update tickets.

## Personal releases on demand

`release.yml` continues to ship Server Edition for release tags. `personal-release.yml` has only `workflow_dispatch`; there are no tag, push, PR, schedule or workflow-run triggers for Personal packaging. Dispatch on a branch for a nightly, or on a tag containing the workflow for beta/stable. It uses the shared base-image selection, stages the shared server/UI into the restored Tauri shell, signs Mac/Windows artifacts and publishes only desktop feeds. Normal Server Edition releases never move those feeds. Nightlies use the global run ID to avoid collisions with the former workflow's run numbers. Do not dispatch a billable runner without the operator's authorization.
