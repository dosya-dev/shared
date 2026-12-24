/**
 * The activity feed's shared vocabulary: which actions belong to which
 * category, what each action reads as, and how to name the device behind a
 * user-agent string.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * WHY THIS FILE IS COPIED RATHER THAN IMPORTED
 *
 * Same three surfaces as the validation policy (see
 * packages/shared/src/validation/policy.ts for the full account): apps/web
 * deploys from a mirror holding only apps/web/, apps/mobile is decoupled on
 * purpose, and apps/api carries no dependency on this package. So this module
 * is written to be COPIED: no imports, no dependencies, no environment
 * assumptions. `scripts/gen-activity-catalog.mjs` emits a byte-identical copy
 * into each of the three, and the activity-catalog-sync suite in
 * scripts/test-all.mjs fails the gate when a copy goes stale.
 *
 * Before this existed the table lived in three hand-written places -
 * /api/activity's ACTION_CATEGORIES, web's activity page, and mobile's - which
 * meant a new action code had to be added three times or the category filter
 * silently matched nothing for it.
 *
 * Not every copy uses every export: the API only reads CATEGORY_ACTION_NAMES.
 * That is the ordinary cost of a byte-identical copy, and cheaper than three
 * files that disagree.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * ADDING AN ACTION
 *
 *   1. Add it to CATEGORY_ACTIONS under exactly one category. The endpoint ORs
 *      the actions of every selected category, so a duplicate binds twice.
 *   2. Give it an ACTION_LABELS phrase that reads after an actor's name.
 *   3. Run: node scripts/gen-activity-catalog.mjs
 */

export interface ActivityOption {
  value: string;
  label: string;
}

export const ACTIVITY_CATEGORIES: ActivityOption[] = [
  { value: "files", label: "Files" },
  { value: "folders", label: "Folders" },
  { value: "sharing", label: "Sharing" },
  { value: "members", label: "Members" },
  { value: "workspace", label: "Workspace" },
  { value: "comments", label: "Comments" },
];

export const CATEGORY_ACTIONS: Record<string, ActivityOption[]> = {
  files: [
    { value: "file_uploaded", label: "File uploaded" },
    { value: "file_version_uploaded", label: "Version uploaded" },
    { value: "file_downloaded", label: "File downloaded" },
    { value: "file_deleted", label: "File deleted" },
    { value: "file_permanently_deleted", label: "Permanently deleted" },
    { value: "file_restored", label: "File restored" },
    { value: "file_renamed", label: "File renamed" },
    { value: "file_moved", label: "File moved" },
    { value: "file_copied", label: "File copied" },
    { value: "file_locked", label: "File locked" },
    { value: "file_hidden", label: "File hidden" },
  ],
  folders: [
    { value: "folder_created", label: "Folder created" },
    { value: "folder_renamed", label: "Folder renamed" },
    { value: "folder_moved", label: "Folder moved" },
    { value: "folder_deleted", label: "Folder deleted" },
  ],
  sharing: [
    { value: "file_shared", label: "File shared (link)" },
    { value: "file_shared_email", label: "File shared (email)" },
    { value: "folder_shared", label: "Folder shared" },
    { value: "link_revoked", label: "Link revoked" },
    { value: "file_request_created", label: "File request created" },
    { value: "file_request_uploaded", label: "Request upload" },
    { value: "file_request_revoked", label: "Request revoked" },
  ],
  members: [
    { value: "member_invited", label: "Member invited" },
    { value: "member_joined", label: "Member joined" },
    { value: "member_removed", label: "Member removed" },
    { value: "member_left", label: "Member left" },
    { value: "invite_revoked", label: "Invite revoked" },
    { value: "ownership_transferred", label: "Ownership transferred" },
    { value: "member_role_changed", label: "Member role changed" },
    { value: "member_anchor_updated", label: "Folder access changed" },
  ],
  workspace: [
    { value: "workspace_created", label: "Workspace created" },
    { value: "workspace_updated", label: "Workspace updated" },
    { value: "workspace_settings_changed", label: "Settings changed" },
    { value: "role_updated", label: "Role updated" },
    { value: "role_deleted", label: "Role deleted" },
  ],
  comments: [
    { value: "comment_added", label: "Comment added" },
    { value: "comment_deleted", label: "Comment deleted" },
  ],
};

/**
 * The same table as bare action names - what GET /api/activity binds into its
 * `action IN (...)` clause when a category filter is used.
 */
export const CATEGORY_ACTION_NAMES: Record<string, string[]> = Object.fromEntries(
  Object.entries(CATEGORY_ACTIONS).map(([category, options]) => [category, options.map((o) => o.value)]),
);

/** Names come from links and saved filters, so "constructor" is one like any other. */
const own = <T>(table: Record<string, T>, key: string): T | undefined =>
  Object.prototype.hasOwnProperty.call(table, key) ? table[key] : undefined;

/**
 * The actions worth offering given the categories already chosen. With nothing
 * chosen every action is offered - the filter has to be usable on its own.
 * An unknown category is ignored rather than emptying the list, so a stale
 * saved filter cannot leave the Action section blank with no explanation.
 */
export function actionsForCategories(categories: Iterable<string>): ActivityOption[] {
  const chosen: string[] = [];
  for (const c of categories) {
    if (own(CATEGORY_ACTIONS, c)) chosen.push(c);
  }
  if (chosen.length === 0) {
    const all: ActivityOption[] = [];
    for (const list of Object.values(CATEGORY_ACTIONS)) all.push(...list);
    return all;
  }
  const out: ActivityOption[] = [];
  for (const c of chosen) out.push(...CATEGORY_ACTIONS[c]);
  return out;
}

/**
 * The verb phrase that reads after the actor's name: "Ada **uploaded**
 * report.pdf".
 *
 * Deliberately a SUPERSET of the filterable actions above. Feeds that are not
 * the activity page - the dashboard's recent activity, a team's member feed -
 * render whatever the audit log threw at them, including codes no category
 * offers (a redemption, a settings write). A code with no phrase here falls
 * back to its own machine name, which is readable but not a sentence.
 */
export const ACTION_LABELS: Record<string, string> = {
  file_uploaded: "uploaded", file_version_uploaded: "uploaded a new version of",
  file_downloaded: "downloaded", file_deleted: "deleted", file_permanently_deleted: "permanently deleted",
  file_restored: "restored", file_renamed: "renamed", file_moved: "moved", file_copied: "copied",
  file_locked: "locked", file_hidden: "changed visibility of",
  folder_created: "created folder", folder_renamed: "renamed folder", folder_moved: "moved folder",
  folder_deleted: "deleted folder",
  file_shared: "shared", file_shared_email: "shared via email", folder_shared: "shared folder",
  link_revoked: "revoked link for", file_request_created: "created file request",
  file_request_uploaded: "uploaded to request", file_request_revoked: "revoked file request",
  member_invited: "invited", member_joined: "joined", member_removed: "removed",
  member_left: "left the workspace", invite_revoked: "revoked invite for",
  ownership_transferred: "transferred ownership to", member_anchor_updated: "changed the folder access of",
  member_role_changed: "changed the role of",
  workspace_created: "created workspace", workspace_updated: "updated workspace",
  workspace_settings_changed: "changed settings", settings_updated: "updated settings",
  role_updated: "updated role", role_deleted: "deleted role", role_changed: "changed role of",
  comment_added: "commented on", comment_deleted: "deleted comment on",
  file_unlocked: "unlocked", folder_unlocked: "unlocked folder", folder_locked: "locked folder",
  file_unhidden: "changed visibility of", folder_hidden: "changed visibility of folder",
  folder_unhidden: "changed visibility of folder",
  files_batch_deleted: "deleted multiple files", share_link_unlocked: "unlocked share link",
  comment_edited: "edited comment on", role_created: "created role",
  favourite_added: "favourited", favourite_removed: "unfavourited",
  group_created: "created group", group_updated: "updated group", group_deleted: "deleted group",
  group_item_added: "added to group", group_item_removed: "removed from group",
  dmca_reported: "reported (DMCA)",
  sync_session_started: "started a sync", sync_session_completed: "completed a sync",
  sync_session_failed: "sync failed",
  profile_updated: "updated profile", plan_changed: "changed plan",
  gumroad_license_redeemed: "redeemed a Gumroad package", voucher_redeemed: "redeemed a coupon code",
};

/**
 * "file_uploaded" -> "uploaded", falling back to the machine name with its
 * underscores opened up. The fallback matters: the API grows action codes
 * faster than any client learns them, and an unknown code must still read as a
 * sentence rather than disappear.
 */
export function actionPhrase(action: string): string {
  const known = own(ACTION_LABELS, action);
  if (known) return known;
  return (action || "").replace(/_/g, " ");
}

/** "file_uploaded" -> "File uploaded", for a row with no actor beside it. */
export function humanAction(action: string): string {
  for (const list of Object.values(CATEGORY_ACTIONS)) {
    for (const option of list) {
      if (option.value === action) return option.label;
    }
  }
  const s = (action || "").replace(/_/g, " ");
  return s.charAt(0).toUpperCase() + s.slice(1);
}

export interface ParsedUA {
  browser: string;
  os: string;
}

/**
 * Lightweight user-agent -> browser/OS, so an activity detail can say
 * "Chrome 120 · macOS" rather than print 180 characters of UA string.
 */
export function parseUA(ua: string | null | undefined): ParsedUA {
  if (!ua) return { browser: "Unknown", os: "" };

  let os = "";
  if (/Windows NT/.test(ua)) os = "Windows";
  else if (/iPhone|iPad|iPod/.test(ua)) os = "iOS";
  else if (/Android/.test(ua)) os = "Android";
  else if (/CrOS/.test(ua)) os = "ChromeOS";
  else if (/Mac OS X|Macintosh/.test(ua)) os = "macOS";
  else if (/Linux/.test(ua)) os = "Linux";

  // Order matters: Edge and Opera UAs also contain "Chrome"; Chrome's contains "Safari".
  let m: RegExpMatchArray | null;
  let browser = "Unknown";
  if ((m = ua.match(/Edg\/(\d+)/))) browser = `Edge ${m[1]}`;
  else if ((m = ua.match(/OPR\/(\d+)/))) browser = `Opera ${m[1]}`;
  else if ((m = ua.match(/Firefox\/(\d+)/))) browser = `Firefox ${m[1]}`;
  else if ((m = ua.match(/Chrome\/(\d+)/))) browser = `Chrome ${m[1]}`;
  else if ((m = ua.match(/Version\/(\d+)[.\d]*\s+.*Safari/))) browser = `Safari ${m[1]}`;
  else if (/Safari/.test(ua)) browser = "Safari";

  return { browser, os };
}
