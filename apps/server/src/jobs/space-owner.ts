/**
 * The owner of a job that runs as the space rather than as a person (automations.md §4): the
 * `space-runner` Linux user, the space's secrets only, approvals answered by the space's admins.
 * It is not a person id, so a job token for it carries no person.
 */
export const SPACE_OWNER = "space";
export const SPACE_RUNNER_USER = "space-runner";
