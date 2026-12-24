// The activity catalogue for Google Analytics, shared by the web app, the
// mobile app and the desktop app, and by the API relay the two native apps
// send through (apps/api/src/pages/api/analytics/collect.ts).
//
// It is derived from what an app asks the API to do. One table here instead
// of a track() call in every screen: when a request succeeds, the app's API
// client asks activityFromApi() whether it was an action worth counting, and
// sends the named event.
//
// Everything sent is a category. No file names, no ids, no search terms, no
// email addresses, no share tokens: an event says "a share was created with a
// password", never which file or for whom. Paths are matched after their ids
// are replaced, and nothing from a request body ever reaches an event.
//
// This file is the source of truth. The web app, the mobile app and the API
// cannot import packages/*, so scripts/gen-analytics-events.mjs copies it into
// each of them; the desktop app imports it from @dosya-dev/shared.
//
// Pure functions, unit-tested in events.unit.test.ts.

export type ActivityEvent = { name: string; params?: Record<string, string | number | boolean> };

type Rule = { method: string; path: RegExp; event: ActivityEvent };

const ID = '[^/]+';

function rule(method: string, path: string, name: string, params?: ActivityEvent['params']): Rule {
  return { method, path: new RegExp(`^${path}$`), event: params ? { name, params } : { name } };
}

/** Order matters only where a longer path would also match a shorter one; the first match wins. */
const RULES: Rule[] = [
  // Account and sign-in
  rule('POST', '/api/auth/login', 'login', { method: 'password' }),
  rule('POST', '/api/auth/2fa/verify', 'login', { method: 'two_factor' }),
  rule('POST', '/api/auth/logout', 'logout'),
  rule('POST', '/api/auth/tv/approve', 'tv_sign_in_approve'),
  rule('POST', '/api/auth/extension/authorize', 'extension_authorize'),
  rule('POST', '/api/me/2fa/verify-totp', 'two_factor_enable', { method: 'totp' }),
  rule('POST', '/api/me/2fa/enable-email', 'two_factor_enable', { method: 'email' }),
  rule('POST', '/api/me/2fa/disable', 'two_factor_disable'),
  rule('POST', '/api/me/2fa/recovery-codes', 'recovery_codes_generate'),
  rule('POST', '/api/me/delete-request', 'account_delete_request'),
  rule('PATCH', '/api/me/appearance', 'appearance_change'),
  rule('PATCH', '/api/onboarding', 'onboarding_update'),
  rule('POST', `/api/family/join/${ID}`, 'family_join'),

  // Files and folders
  rule('POST', '/api/upload/init', 'upload_start'),
  // A small file goes up in this one request, without an init before it.
  rule('PUT', '/api/upload/file', 'upload_start'),
  rule('POST', '/api/files/batch-delete', 'file_delete', { batch: true }),
  rule('POST', '/api/files/download-archive', 'file_download', { kind: 'archive' }),
  rule('POST', `/api/files/${ID}/move`, 'file_move'),
  rule('POST', `/api/files/${ID}/copy`, 'file_copy'),
  rule('POST', `/api/files/${ID}/unlock`, 'file_unlock'),
  rule('POST', `/api/files/${ID}/versions/restore`, 'file_version_restore'),
  rule('PATCH', `/api/files/${ID}`, 'file_update'),
  rule('DELETE', `/api/files/${ID}`, 'file_delete', { batch: false }),
  rule('POST', '/api/folders', 'folder_create'),
  rule('PATCH', `/api/folders/${ID}`, 'folder_update'),
  rule('DELETE', `/api/folders/${ID}`, 'folder_delete'),
  rule('POST', '/api/favourites', 'favourite_add'),
  rule('DELETE', `/api/favourites(/${ID})?`, 'favourite_remove'),
  rule('POST', '/api/comments', 'comment_create'),
  rule('DELETE', `/api/comments/${ID}`, 'comment_delete'),
  rule('GET', '/api/duplicates', 'duplicates_view'),
  rule('POST', '/api/files/takeout-metadata', 'takeout_import'),

  // Finding things
  rule('POST', '/api/search/content', 'search', { mode: 'content' }),
  rule('POST', '/api/search', 'search', { mode: 'files' }),
  rule('GET', '/api/search/content', 'search', { mode: 'content' }),
  rule('GET', '/api/search', 'search', { mode: 'files' }),
  rule('POST', '/api/folders/search', 'search', { mode: 'folders' }),
  rule('PATCH', '/api/me/ai-search', 'ai_search_toggle'),
  rule('PATCH', `/api/workspaces/${ID}/ai-search`, 'ai_search_toggle'),

  // Sharing and collecting
  rule('POST', '/api/shares', 'share_create'),
  rule('PATCH', `/api/shares/${ID}`, 'share_update'),
  rule('POST', `/api/shares/${ID}/revoke`, 'share_revoke'),
  rule('GET', `/api/shares/${ID}/analytics`, 'share_analytics_view'),
  rule('POST', '/api/file-requests', 'file_request_create'),
  rule('PATCH', `/api/file-requests/${ID}`, 'file_request_update'),
  rule('DELETE', `/api/file-requests/${ID}`, 'file_request_delete'),
  rule('POST', `/api/file-requests/${ID}/resend`, 'file_request_resend'),
  rule('POST', '/api/remote-downloads', 'remote_download_create'),

  // Vault and Personas
  rule('POST', '/api/e2ee/user-keys', 'vault_create'),
  rule('DELETE', '/api/e2ee/user-keys', 'vault_destroy'),
  rule('POST', '/api/e2ee/destroy-request', 'vault_destroy_request'),
  rule('POST', '/api/e2ee/personas/key', 'personas_enable'),

  // Workspaces and team
  rule('POST', '/api/workspaces', 'workspace_create'),
  rule('PATCH', `/api/workspaces/${ID}/settings`, 'workspace_settings_update'),
  rule('PATCH', `/api/workspaces/${ID}/branding`, 'branding_update'),
  rule('POST', `/api/workspaces/${ID}/branding`, 'branding_update'),
  rule('POST', `/api/workspaces/${ID}/transfer`, 'workspace_transfer'),
  rule('POST', `/api/workspaces/${ID}/leave`, 'workspace_leave'),
  rule('DELETE', `/api/workspaces/${ID}`, 'workspace_delete'),
  rule('POST', '/api/team/invite', 'team_invite'),
  rule('POST', '/api/team/invite-link', 'team_invite_link_create'),
  rule('POST', `/api/team/invites/${ID}/resend`, 'team_invite_resend'),
  rule('POST', `/api/team/invites/${ID}/revoke`, 'team_invite_revoke'),
  rule('PATCH', `/api/team/members/${ID}`, 'team_member_update'),
  rule('DELETE', `/api/team/members/${ID}`, 'team_member_remove'),
  rule('POST', '/api/roles', 'role_create'),
  rule('PATCH', `/api/roles/${ID}`, 'role_update'),
  rule('DELETE', `/api/roles/${ID}`, 'role_delete'),
  rule('POST', '/api/groups', 'group_create'),
  rule('DELETE', `/api/groups/${ID}`, 'group_delete'),

  // Developers and integrations
  rule('POST', '/api/me/api-keys', 'api_key_create'),
  rule('DELETE', `/api/me/api-keys/${ID}`, 'api_key_delete'),
  rule('POST', '/api/webhooks', 'webhook_create'),
  rule('DELETE', `/api/webhooks/${ID}`, 'webhook_delete'),
  rule('POST', `/api/webhooks/${ID}/test`, 'webhook_test'),
  rule('POST', '/api/oauth/consent', 'integration_authorize', { integration: 'oauth' }),
  rule('POST', '/api/wp/connect/authorize', 'integration_authorize', { integration: 'wordpress' }),
  rule('POST', '/api/wp/sites', 'wordpress_site_connect'),
  rule('POST', '/api/cloud/imports', 'cloud_import_start'),
  rule('POST', `/api/cloud/imports/${ID}/cancel`, 'cloud_import_cancel'),
  rule('POST', '/api/rclone/jobs', 'rclone_job_create'),
  rule('DELETE', `/api/rclone/jobs/${ID}`, 'rclone_job_delete'),
  rule('POST', '/api/notifications/push/subscribe', 'push_subscribe'),

  // Billing (begin_checkout and purchase are sent with their figures elsewhere)
  rule('POST', '/api/billing/cancel', 'cancel_subscription'),
  rule('POST', '/api/billing/refund', 'refund_request'),
  rule('POST', '/api/billing/portal', 'billing_portal_open'),
  rule('POST', '/api/billing/coupon/validate', 'coupon_apply'),

  // In-app feedback
  rule('POST', '/api/feedback', 'feedback_sent'),
  rule('POST', '/api/feedback/exit', 'exit_reason_given'),
  rule('POST', `/api/feedback/survey/${ID}/shown`, 'survey_shown'),
  rule('POST', `/api/feedback/survey/${ID}/answer`, 'survey_answered'),
  rule('POST', `/api/feedback/survey/${ID}/skip`, 'survey_skipped'),

  // Support
  rule('POST', '/api/support/chat/start', 'support_chat_start'),
  rule('POST', '/api/support/chat/rating', 'support_chat_rating'),
  rule('POST', '/api/support/chat/end', 'support_chat_end'),
  rule('POST', '/api/support/tickets', 'support_ticket_create'),
  rule('POST', `/api/support/tickets/${ID}/close`, 'support_ticket_close'),
];

/** The event a successful API call stands for, or null when it is only a read. */
export function activityFromApi(method: string | undefined, path: string): ActivityEvent | null {
  const m = (method ?? 'GET').toUpperCase();
  const p = path.split('?')[0].replace(/\/+$/, '') || '/';
  for (const r of RULES) {
    if (r.method === m && r.path.test(p)) return r.event;
  }
  return null;
}

/**
 * A click on a download link, from its href: any anchor the app renders for
 * /api/files/<id>/download. The id itself is dropped.
 */
export function downloadEventFromHref(href: string): ActivityEvent | null {
  let path: string;
  try {
    path = new URL(href, 'https://app.dosya.dev').pathname;
  } catch {
    return null;
  }
  if (/^\/api\/files\/[^/]+\/download$/.test(path)) return { name: 'file_download', params: { kind: 'file' } };
  return null;
}

/**
 * Route segments that identify a thing (file, persona, ticket, share, token)
 * become ":id", so a page_view says "a share analytics page" and not which
 * share. Anything after a known prefix is redacted; unknown routes keep only
 * segments that look like words.
 */
const ID_ROUTES = ['/personas', '/file-requests', '/support', '/shared', '/save', '/editor', '/text-editor', '/family/join', '/s'];

export function sanitizeAppPath(pathname: string): string {
  const clean = pathname.split('?')[0].split('#')[0];
  for (const prefix of ID_ROUTES) {
    if (clean === prefix) return clean;
    if (clean.startsWith(prefix + '/')) return `${prefix}/:id`;
  }
  // A segment with digits or 20+ characters is an identifier of some kind.
  return clean
    .split('/')
    .map((seg) => (seg && (/\d/.test(seg) || seg.length >= 20) ? ':id' : seg))
    .join('/');
}

/** Upload sizes as bands, so a report can say how big things people send without a single exact size leaving the app. */
export function sizeBand(bytes: number): string {
  const MB = 1_048_576;
  if (!Number.isFinite(bytes) || bytes < 0) return 'unknown';
  if (bytes < MB) return 'under_1mb';
  if (bytes < 10 * MB) return '1_10mb';
  if (bytes < 100 * MB) return '10_100mb';
  if (bytes < 1024 * MB) return '100mb_1gb';
  if (bytes < 10 * 1024 * MB) return '1_10gb';
  return 'over_10gb';
}

// ---------------------------------------------------------------------------
// The relay's contract. The mobile and desktop apps have no Google tag: they
// post small batches to the API, which forwards them. The API accepts only
// what cleanRelayEvent() lets through, so a client bug cannot leak a file
// name: an unknown event is dropped, an unknown parameter is dropped, and a
// value that does not look like a category is dropped.
// ---------------------------------------------------------------------------

/** Events an app sends by name, on top of the ones derived from API calls. */
const DIRECT_EVENTS: Array<{ name: string; params: string[] }> = [
  { name: 'page_view', params: ['screen'] },
  { name: 'app_open', params: [] },
  { name: 'sign_up', params: ['method'] },
  { name: 'login', params: ['method'] },
  { name: 'logout', params: [] },
  { name: 'file_upload', params: ['size_band', 'source'] },
  { name: 'file_download', params: ['kind'] },
  { name: 'paywall_view', params: ['source'] },
  { name: 'purchase_complete', params: ['store', 'kind'] },
  { name: 'sync_complete', params: ['result'] },
];

/** Parameters the relay stamps itself; a client may not set them. */
const RELAY_OWNED_PARAMS = ['app_platform', 'app_version', 'app_channel', 'session_id', 'engagement_time_msec', 'timestamp_micros', 'page_location', 'page_title'];

export const RELAY_EVENT_NAMES: ReadonlySet<string> = new Set([
  ...RULES.map((r) => r.event.name),
  ...DIRECT_EVENTS.map((e) => e.name),
]);

export const RELAY_PARAM_KEYS: ReadonlySet<string> = new Set([
  ...RULES.flatMap((r) => Object.keys(r.event.params ?? {})),
  ...DIRECT_EVENTS.flatMap((e) => e.params),
]);

/** What each event may carry: a parameter of one is not one of another. True where it is yes or no. */
const RELAY_EVENT_PARAMS: ReadonlyMap<string, ReadonlyMap<string, boolean>> = (() => {
  const byEvent = new Map<string, Map<string, boolean>>();
  const allow = (name: string, key: string, flag: boolean) => {
    const params = byEvent.get(name) ?? new Map<string, boolean>();
    byEvent.set(name, params.set(key, flag));
  };
  for (const { event } of RULES) for (const [key, value] of Object.entries(event.params ?? {})) allow(event.name, key, typeof value === 'boolean');
  for (const event of DIRECT_EVENTS) for (const key of event.params) allow(event.name, key, false);
  return byEvent;
})();

/** A category or a band: one short word. No dot, so no file name, and not a bare number. */
const RELAY_CATEGORY = /^(?!\d+$)[A-Za-z0-9_-]{1,40}$/;
/** A route template, as sanitizeAppPath and screenFromSegments write it. */
const RELAY_SCREEN = /^\/[A-Za-z0-9_:/-]{0,63}$/;

/**
 * What the relay will forward of one event, or null when its name is not in
 * the catalogue. Parameters the catalogue does not give this event, the
 * relay's own parameters, and values that are not a category (or, where the
 * catalogue says so, a yes or no) are left out rather than refused, so one bad
 * parameter does not lose the event.
 */
export function cleanRelayEvent(name: unknown, params: unknown): ActivityEvent | null {
  if (typeof name !== 'string' || !RELAY_EVENT_NAMES.has(name)) return null;
  const out: Record<string, string | number | boolean> = {};
  if (params && typeof params === 'object' && !Array.isArray(params)) {
    for (const [key, value] of Object.entries(params as Record<string, unknown>)) {
      const flag = RELAY_EVENT_PARAMS.get(name)?.get(key);
      if (flag === undefined || RELAY_OWNED_PARAMS.includes(key)) continue;
      if (flag ? typeof value === 'boolean' : typeof value === 'string' && (key === 'screen' ? RELAY_SCREEN : RELAY_CATEGORY).test(value)) {
        out[key] = value as string | boolean;
      }
    }
  }
  return Object.keys(out).length ? { name, params: out } : { name };
}

/**
 * A screen name from a route template, for apps whose router hands out the
 * template itself (expo-router segments such as ["(tabs)", "vault", "space",
 * "[id]"]). Groups in parentheses are not part of the address and are dropped;
 * a dynamic segment becomes ":id". Everything under the Vault is reported as
 * "/vault" and nothing deeper.
 */
export function screenFromSegments(segments: readonly string[]): string {
  const parts: string[] = [];
  for (const seg of segments) {
    if (!seg || (seg.startsWith('(') && seg.endsWith(')'))) continue;
    if (seg.startsWith('[') && seg.endsWith(']')) parts.push(':id');
    else if (/^[a-z0-9_-]{1,40}$/i.test(seg) && !/\d{3,}/.test(seg)) parts.push(seg);
    else parts.push(':id');
  }
  if (parts[0] === 'vault' || parts[0] === 'vault-diagnostics') return '/vault';
  return '/' + parts.join('/');
}
