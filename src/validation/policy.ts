/**
 * The one place every input rule in dosya.dev is written down.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * WHY THIS FILE IS COPIED RATHER THAN IMPORTED
 *
 * Three of the five surfaces cannot import from `@dosya-dev/shared`:
 *
 *   - `apps/web` is deployed from a mirror that contains only `apps/web/`, so a
 *     `../../packages/*` reference escapes that repo and fails the Cloudflare
 *     Pages build (see the note in its vite.config.ts).
 *   - `apps/mobile` is deliberately decoupled from the package (see
 *     `src/lib/format.ts`); EAS builds the working directory.
 *   - `apps/api` carries no dependency on it either.
 *
 * The previous answer to that was to hand-write the same rule in each place and
 * hope. That is how mobile's sign-up ended up validating nothing at all while
 * desktop validated four password clauses, and how the four share routes drifted
 * until one of them was skipping the password minimum the others enforced.
 *
 * So this module is written to be COPIED: it has no imports, no dependencies,
 * and no environment assumptions. `scripts/gen-validation-policy.mjs` emits a
 * byte-identical copy into each decoupled app and `--check` fails the gate when
 * a copy is stale. Desktop and the CLI, which CAN import the package, import it
 * directly and get the same code by a shorter route.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * TWO CONVENTIONS THAT MAKE THIS USABLE FROM A FORM
 *
 *   1. Every validator returns `string | null` - the message to show, or null
 *      when the value passes. Not a boolean, because a boolean forces the caller
 *      to invent the sentence, and an invented sentence is how a client ends up
 *      disagreeing with the server about what the rule even is.
 *
 *   2. The message is the SERVER's message, verbatim. A client that pre-checks
 *      shows exactly what it would have got back from the API, so pre-checking
 *      changes only the latency, never the wording.
 *
 * Changing a message here changes it on every surface at once. That is the point.
 */

/* ── Limits ──────────────────────────────────────────────────────────────── */

export const LIMITS = {
    /** RFC 5321 practical ceiling. */
    EMAIL_MAX: 254,
    PASSWORD_MIN: 8,
    /**
     * A ceiling, not a security limit. PBKDF2 hashes any length, but an
     * unbounded field is a cheap denial-of-service (megabyte "passwords" hashed
     * on every attempt) and no human types 256 characters. 256 comfortably
     * clears any real passphrase.
     */
    PASSWORD_MAX: 256,

    /**
     * A person's display name.
     *
     * A ceiling, not a formatting rule. This name is not private to the account
     * that sets it: `renderInviteEmail` prints it to whatever address the
     * account holder invites, in a mail sent from our own domain. Unbounded, it
     * is a free text field addressed at strangers - a whole phishing paragraph
     * with our From line on it. 80 characters is longer than any real name and
     * short enough that the invite still reads as an invite.
     */
    DISPLAY_NAME_MAX: 80,

    /**
     * A workspace's name. Shown in the switcher, in member lists and in the
     * invite mail next to the display name above, so it carries the same
     * ceiling for the same reason.
     */
    WORKSPACE_NAME_MAX: 80,

    /** A file name is one path segment. */
    FILE_NAME_MAX: 255,
    /**
     * A folder name is one path segment too, and segments become directories.
     * It holds as much as a file name, because a client that mirrors a tree
     * sends the names it finds on a disk, and those go up to 255 on Windows,
     * macOS and Linux. A name we refuse costs it everything below that folder.
     * Counted in UTF-16 units, as Windows and macOS count it.
     */
    FOLDER_NAME_MAX: 255,
    /**
     * `POST /api/folders` accepts a slash-joined path and splits it. As long
     * as Linux lets a whole path be: 16 names of the full length fit into it.
     */
    FOLDER_PATH_MAX: 4096,
    /**
     * And how many folders that path may name. Each of them costs the server a
     * write in the same request, so this is what bounds the work, not the
     * characters. 250 is what the 500 characters a path used to have could
     * hold at most, so no path that was ever accepted is refused.
     */
    FOLDER_PATH_MAX_FOLDERS: 250,

    SHARE_PASSWORD_MIN: 8,
    /** Hard ceiling. A workspace's own `share_max_expiry_days` CLAMPS below this. */
    SHARE_MAX_EXPIRY_DAYS: 3650,
    SHARE_MAX_BUNDLE_FILES: 100,

    COMMENT_BODY_MAX: 5000,

    TICKET_SUBJECT_MAX: 200,
    TICKET_BODY_MAX: 10_000,
    TICKET_MAX_OPEN: 10,

    API_KEY_NAME_MAX: 64,
    API_KEY_MAX_KEYS: 20,
} as const;

export const SHARE_LOCK_MODES = ["none", "view_only", "full_lock"] as const;
export type ShareLockMode = (typeof SHARE_LOCK_MODES)[number];

export const API_KEY_SCOPES = ["full", "read", "upload", "backup"] as const;
export type ApiKeyScope = (typeof API_KEY_SCOPES)[number];

export const API_KEY_SURFACES = ["webdav", "sftp", "s3", "api"] as const;
export type ApiKeySurface = (typeof API_KEY_SURFACES)[number];

export const TICKET_CATEGORIES = [
    "bug", "billing", "technical", "account", "feature_request", "other",
] as const;
export type TicketCategory = (typeof TICKET_CATEGORIES)[number];

/* ── Email ───────────────────────────────────────────────────────────────── */

const EMAIL_RE =
    /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*\.[a-zA-Z]{2,}$/;

export function isValidEmail(email: string): boolean {
    if (!email || email.length > LIMITS.EMAIL_MAX) return false;

    const at = email.lastIndexOf("@");
    if (at <= 0) return false;
    let domain = email.slice(at + 1);

    // Reject URL structure BEFORE the parse below. `new URL()` is a URL parser,
    // not a hostname validator: it cheerfully drops a path, port, query or
    // fragment and hands back a clean hostname, so "bucher.example/evil" would
    // normalise to "xn--bcher-kva.example" and pass - while the caller goes on
    // to store and mail the ORIGINAL string. Every character here is illegal in
    // a domain and already rejected by the ASCII regex below, so this only
    // stops the IDN spelling from being a way around it.
    if (/[/\\:?#@[\]]/.test(domain)) return false;

    // The regex is deliberately ASCII-only - that is the form a domain actually
    // takes on the wire (DNS is punycode). An internationalised domain like
    // "bucher.example" is legal but non-ASCII, so it is normalised to its
    // punycode form, exactly as a resolver would see it. Only the domain is
    // touched, and only when it carries non-ASCII characters, so every ordinary
    // ASCII address takes the identical path it always did.
    if (/[^\x00-\x7f]/.test(domain)) {
        try {
            domain = new URL("http://" + domain).hostname;
        } catch {
            return false;
        }
    }
    return EMAIL_RE.test(email.slice(0, at) + "@" + domain);
}

/**
 * The message a form should show. Deliberately the same sentence the API
 * returns, so a client-side pre-check is invisible except for being faster.
 */
export function validateEmail(email: string): string | null {
    return isValidEmail(email) ? null : "Valid email is required";
}

/* ── Password ────────────────────────────────────────────────────────────── */

/**
 * Length at both ends, plus (when the caller knows it) not the account's own
 * email. Returns null when valid.
 *
 * Deliberately NO composition rules (upper/lower/digit/special). Forcing a
 * character mix pushes people toward short, mangled, hard-to-remember passwords
 * ("P@ss1!") and actively rejects a long passphrase - "correct horse battery
 * staple" - which is stronger and more memorable. NIST SP 800-63B says the same:
 * screen for length, drop composition mandates. The lower bound stays at 8 so a
 * trivially short password is still refused; the upper bound caps an
 * unbounded-input DoS (see LIMITS.PASSWORD_MAX) without touching any real one.
 */
export function validatePassword(password: string, email?: string | null): string | null {
    if (password.length < LIMITS.PASSWORD_MIN) {
        return `Password must be at least ${LIMITS.PASSWORD_MIN} characters`;
    }
    if (password.length > LIMITS.PASSWORD_MAX) {
        return `Password must be at most ${LIMITS.PASSWORD_MAX} characters`;
    }
    if (email && passwordMatchesEmail(password, email)) {
        return "Password can't be your email address";
    }
    return null;
}

/**
 * True when the password is the account's own email, or the part before the @,
 * ignoring case and surrounding spaces. NIST SP 800-63B asks verifiers to refuse
 * "context-specific words, such as the name of the service, the username" - and
 * the email IS the username here: anyone who knows it would try it first.
 * Deliberately exact matches only: "alice" refused, "alice-likes-long-walks" not,
 * because a passphrase that merely contains a name is not the guessable case.
 */
export function passwordMatchesEmail(password: string, email: string): boolean {
    const pw = password.trim().toLowerCase();
    const addr = email.trim().toLowerCase();
    if (!pw || !addr) return false;
    if (pw === addr) return true;
    const at = addr.lastIndexOf("@");
    return at > 0 && pw === addr.slice(0, at);
}

/* ── Display name ────────────────────────────────────────────────────────── */

/*
 * Code points that have no glyph of their own and so cannot be told apart by
 * eye: C0/C1 controls, and the Unicode "format" class (Cf) - zero-width
 * spaces and joiners, the word joiner, soft hyphen, bidi embeddings and
 * overrides, the byte-order mark, interlinear annotation marks. Written as
 * explicit ranges rather than `\p{Cf}` so the same file runs unchanged in
 * every engine that receives a copy of it.
 *
 * Bounty report 2026-09-17: "\u200Bacme" was accepted as a workspace name and
 * rendered identically to "acme"; a name made of nothing but these characters
 * passed the "required" check because `trim()` strips only U+FEFF.
 */
// eslint-disable-next-line no-control-regex
const INVISIBLE_CHARS = /[\u0000-\u001F\u007F-\u009F\u00AD\u061C\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u206F\uFEFF\uFFF9-\uFFFB]/;

/** Combining marks: visible only when attached to a base character. */
const COMBINING_MARK = /[\u0300-\u036F\u0483-\u0489\u0591-\u05BD\u0610-\u061A\u064B-\u065F\u1AB0-\u1AFF\u1DC0-\u1DFF\u20D0-\u20FF\uFE00-\uFE0F\uFE20-\uFE2F]/;

/**
 * ZWNJ (U+200C) and ZWJ (U+200D) are letters' worth of meaning in Persian,
 * Arabic-script and Indic text, and glue emoji sequences together, so they
 * are kept when BOTH neighbours come from a script that can use them. Latin,
 * Greek, Cyrillic and Hebrew all sit below U+0600 and never do; a joiner next
 * to one of those, a digit, a space, or at either end is only ever a trick.
 */
function joinerHasScriptNeighbours(chars: string[], i: number): boolean {
    const prev = chars[i - 1];
    const next = chars[i + 1];
    if (prev === undefined || next === undefined) return false;
    const usesJoiners = (c: string) =>
        (c.codePointAt(0) ?? 0) >= 0x0600 && !INVISIBLE_CHARS.test(c) && c.trim() !== "";
    return usesJoiners(prev) && usesJoiners(next);
}

/**
 * The one transformation this file applies to a name: canonical (NFC) form,
 * invisible characters removed, surrounding whitespace trimmed. Nothing here
 * changes what a name LOOKS like - which is the point. Every name that goes
 * into a member list, a workspace switcher or an invite email passes through
 * this first, so what is stored is what the reader sees.
 */
export function normalizeName(raw: unknown): string {
    if (typeof raw !== "string") return "";
    const chars = Array.from(raw.normalize("NFC"));
    let out = "";
    for (let i = 0; i < chars.length; i++) {
        const c = chars[i];
        if (c === "\u200C" || c === "\u200D") {
            if (joinerHasScriptNeighbours(chars, i)) out += c;
            continue;
        }
        if (INVISIBLE_CHARS.test(c)) continue;
        out += c;
    }
    return out.trim();
}

/** True when at least one character would put ink on the page. */
function hasVisibleCharacter(normalized: string): boolean {
    for (const c of normalized) {
        if (c.trim() === "") continue;
        if (COMBINING_MARK.test(c)) continue;
        return true;
    }
    return false;
}

function validateName(raw: string, max: number): string | null {
    const name = normalizeName(raw);
    if (name.length < 1 || !hasVisibleCharacter(name)) return "Name is required";
    if (name.length > max) return `Name is too long (max ${max} chars)`;
    return null;
}

/**
 * A person's own name, as shown to other people.
 *
 * A bound plus the normalisation above, and no character class beyond that:
 * apostrophes, hyphens, spaces, every script in Unicode and the ordering
 * conventions of a hundred cultures are all legitimate, and every "sanitiser"
 * applied to them is wrong about somebody. Escaping is a render-time concern
 * and already handled where it belongs (escapeHtml on the way into every
 * email, React on the way into the DOM).
 *
 * Callers store `normalizeName(raw)`, not `raw`: this validates the form that
 * will be stored, so a stripped prefix cannot smuggle length past the cap.
 *
 * `PUT /api/me/name` capped this from the start; the two signup routes did not,
 * which made the cap one authenticated PUT away from meaningless. All three
 * call this now so they cannot drift again.
 */
export function validateDisplayName(name: string): string | null {
    return validateName(name, LIMITS.DISPLAY_NAME_MAX);
}

/**
 * The same bound, applied instead of enforced.
 *
 * An identity provider's profile name arrives with a LOGIN, not with a form,
 * and the person signing in cannot see an error message or fix the field. So
 * the OAuth paths trim to the ceiling rather than refusing the request: the
 * alternative is failing somebody's sign-in over the length of their Google
 * profile name. Without it the cap above would be a front door with the back
 * one open, since the account holder controls that profile too.
 */
export function clampDisplayName(name: string): string {
    return normalizeName(name).slice(0, LIMITS.DISPLAY_NAME_MAX);
}

/**
 * A workspace's name. `POST /api/workspaces` and `PUT /api/workspaces/:id`
 * each carried their own inline trim-and-count; both call this now.
 */
export function validateWorkspaceName(name: string): string | null {
    return validateName(name, LIMITS.WORKSPACE_NAME_MAX);
}

/* ── File and folder names ───────────────────────────────────────────────── */

/**
 * A name is a single path segment: never a path separator, a "." / ".."
 * traversal segment, or a control character. Names are echoed back to sync
 * clients (CLI, WebDAV, S3, SFTP) which build local filesystem paths from them,
 * so a name like "..\\evil" or "a/b" would let a hostile workspace object escape
 * a victim's sync root. That is the whole security property, and it is why this
 * class exists.
 *
 * `< > " '` USED TO BE IN HERE and deliberately are not any more.
 *
 * They were blocked as "markup/shell metacharacters", but they are ordinary,
 * legal filename characters on every platform dosya.dev syncs with - "Don't
 * Stop Believin'.mp3" and `5" nails.jpg` are not attacks. Blocking them bought
 * nothing and cost correctness two ways:
 *
 *   1. It was never a real gate. Upload and sync commit apply no name policy at
 *      all, so those names have always been able to land. Anything downstream
 *      that mishandled them was already exposed; rename was not protecting it.
 *   2. It produced a flow users could reach and not escape. Sync "Don't.txt"
 *      in - fine. Rename it in the UI - "Name contains invalid characters", on
 *      a file the product itself accepted.
 *
 * Escaping is a render-time concern and is handled where it belongs: WebDAV and
 * S3 XML both interpolate through `esc()`, every outbound email goes through
 * escapeHtml, and React escapes by default. Widening the ingest paths to use
 * this same function is what actually closes the traversal hole - see
 * validateFileName's callers.
 */
const INVALID_NAME_CHARS = /[\/\\\x00-\x1f]/;

/** True if `name` is a safe single-segment file/folder name. */
export function isValidEntityName(name: unknown): name is string {
    if (typeof name !== "string") return false;
    const trimmed = name.trim();
    if (trimmed.length === 0) return false;
    if (trimmed === "." || trimmed === "..") return false;
    if (INVALID_NAME_CHARS.test(trimmed)) return false;
    return true;
}

/**
 * Make an inbound file name safe to store, without refusing it.
 *
 * The ingest paths do not validate, they SANITISE - and correctly so. A sync
 * batch of 5000 files must not be refused because one of them is oddly named,
 * and the name is only ever a label plus a trailing R2 key segment. Traversal is
 * neutralised rather than rejected.
 *
 * This was the same six lines copy-pasted into `upload/init.ts` and
 * `sync/commit.ts`, and MISSING ENTIRELY from
 * `upload-request/[token]/upload.ts` - the anonymous path, where `fileName`
 * came straight off the `x-file-name` header and was interpolated into
 * `${workspace_id}/${fileId}/${fileName}`. That is the one place it mattered
 * most and the one place it was absent, which is what a copy-pasted invariant
 * eventually does.
 *
 * Only a WHOLE name of "." or ".." is neutralised. It used to replace every
 * "..", which stored "...rclonelink" as "_.rclonelink" and failed rclone's
 * TestDirLinksInvalidName in the upstream nightly.
 *
 * Returns "" for an unusable name so the caller can apply its own fallback.
 */
export function sanitizeIngestName(raw: unknown): string {
    // A name that is not a string (a number, an array, an object straight out
    // of a JSON body) is unusable, not a crash: `(raw ?? "").trim` threw a
    // TypeError and /api/upload/init answered 500 (Sentry 162690382).
    if (typeof raw !== "string") return "";
    const name = raw
        .trim()
        .replace(/[\/\\]/g, "_")
        // eslint-disable-next-line no-control-regex
        .replace(/[\x00-\x1f\x7f]/g, "");
    // With every separator gone, a single name can only address another
    // directory by BEING "." or "..". A ".." inside a name ("notes..txt", or
    // rclone's "...rclonelink" for a symlink called "..") is just characters,
    // and rewriting it renamed the user's file.
    return name === "." || name === ".." ? "_" : name;
}

/** `PUT /api/files/:id/rename`. */
export function validateFileName(name: string): string | null {
    const trimmed = name.trim();
    if (trimmed.length < 1) return "Name is required";
    if (trimmed.length > LIMITS.FILE_NAME_MAX) {
        return `Name too long (max ${LIMITS.FILE_NAME_MAX})`;
    }
    if (!isValidEntityName(trimmed)) return "Name contains invalid characters";
    return null;
}

/** `PUT /api/folders/:id/rename` - one segment, as long as a file name may be. */
export function validateFolderName(name: string): string | null {
    const trimmed = name.trim();
    if (trimmed.length < 1) return "Name is required";
    if (trimmed.length > LIMITS.FOLDER_NAME_MAX) {
        return `Name too long (max ${LIMITS.FOLDER_NAME_MAX})`;
    }
    if (!isValidEntityName(trimmed)) return "Name contains invalid characters";
    return null;
}

/**
 * The separators `POST /api/folders` splits a create path on.
 *
 * BOTH slashes, not just the forward one - a Windows desktop or a WebDAV client
 * hands over "a\b" and the route treats it as a nested path. A client-side check
 * that split on "/" alone would reject "a\b" as an invalid character while the
 * server happily created two folders, which is a disagreement in the direction
 * that is worst: the client refusing something that is actually allowed.
 */
const FOLDER_PATH_SEPARATORS = /[\/\\]/;

/**
 * `POST /api/folders`, which takes a path and creates the missing segments.
 * Mirrors that route's order exactly: whole-path caps, then split, then
 * per-segment length, then per-segment character policy.
 */
export function validateFolderPath(path: string): string | null {
    const raw = path.trim();
    const shape = validateFolderPathShape(raw);
    if (shape) return shape;
    const parts = splitFolderPath(raw);
    if (parts.length === 0) return "Folder name is required";
    for (const part of parts) {
        const problem = validateFolderSegment(part);
        if (problem) return problem;
    }
    return null;
}

/**
 * The whole-path checks only, without the per-segment pass.
 *
 * Split out because `POST /api/folders` runs these BEFORE its membership,
 * permission and anchor checks and the per-segment pass afterwards, so it cannot
 * call `validateFolderPath` in one go without changing which error a caller sees
 * first. Clients have no such interleaving and should call `validateFolderPath`.
 */
export function validateFolderPathShape(path: string): string | null {
    const raw = path.trim();
    if (raw.length < 1) return "Folder name is required";
    if (raw.length > LIMITS.FOLDER_PATH_MAX) {
        return `Path too long (max ${LIMITS.FOLDER_PATH_MAX} chars)`;
    }
    if (splitFolderPath(raw).length > LIMITS.FOLDER_PATH_MAX_FOLDERS) {
        return `Path has too many folders (max ${LIMITS.FOLDER_PATH_MAX_FOLDERS})`;
    }
    return null;
}

/** The route's own split, exported so the route and the clients cannot diverge. */
export function splitFolderPath(path: string): string[] {
    return path
        .split(FOLDER_PATH_SEPARATORS)
        .map((p) => p.trim())
        .filter((p) => p.length > 0);
}

/**
 * One segment of a create path. Separate from `validateFolderName` because the
 * create route names the offending segment in its message and the rename route
 * does not - same rule, different sentence, and both are load-bearing copy.
 */
export function validateFolderSegment(part: string): string | null {
    if (part.length > LIMITS.FOLDER_NAME_MAX) {
        return `Folder name "${part}" is too long (max ${LIMITS.FOLDER_NAME_MAX} chars)`;
    }
    if (!isValidEntityName(part)) {
        return `Folder name "${part}" contains invalid characters`;
    }
    return null;
}

/* ── Upload constraints ──────────────────────────────────────────────────── */

export interface UploadLimits {
    /** Comma-separated, dot-prefixed, lowercase. null = no whitelist. */
    allowed_extensions?: string | null;
    /** Comma-separated, dot-prefixed, lowercase. null = no blacklist. */
    blocked_extensions?: string | null;
    /**
     * The RAW setting, in GB, not a byte count. The server's refusal
     * interpolates this exact value ("File exceeds the 2 GB size limit"), so
     * carrying it verbatim is what keeps the two sentences identical - deriving
     * it back from bytes would reintroduce a rounding difference at the only
     * place the user reads the number.
     */
    max_file_size_gb?: number | null;
    /** A HINT off a 60s-cached counter, never a budget. See below. */
    storage_remaining_bytes?: number | null;
}

/** Bytes in a gigabyte, matching src/lib/constants.ts. */
const GB_BYTES = 1_073_741_824;

/** Invisible characters and line breaks, wherever they stand in a text. */
const UNSEEN = new RegExp(`${INVISIBLE_CHARS.source}|[\\u2028\\u2029]`, "g");

/**
 * A name as it can read once the file is saved: Windows drops the dots and
 * spaces at the end, and browsers leave out characters nobody can see.
 */
function asSaved(name: string): string {
    const seen = name.replace(UNSEEN, "");
    let end = seen.length;
    while (end > 0 && (seen[end - 1] === "." || seen[end - 1].trim() === "")) end--;
    return seen.slice(0, end);
}

/**
 * The extension the upload gate judges, so the client judges the same one.
 * Names are stored exactly as they were sent, so it is read off the name the
 * file ends up with on a computer: "Setup.exe." is a program on Windows.
 */
export function extensionOf(fileName: string): string {
    const name = asSaved(fileName);
    const dot = name.lastIndexOf(".");
    return dot < 0 ? "" : name.slice(dot).toLowerCase();
}

/**
 * A stored extension list as the endings it names. The setting is free text:
 * `exe`, `.exe` and ` .EXE ` are one rule, and a list of nothing but commas
 * and spaces is no list at all.
 */
export function extensionList(raw: string | null | undefined): string[] {
    if (!raw) return [];
    return raw
        .split(",")
        .map((e) => asSaved(e).trim().toLowerCase().replace(/^\.+/, ""))
        .filter(Boolean)
        .map((e) => `.${e}`);
}

/**
 * Would this file be refused? Returns the server's own sentence, or null.
 *
 * Deliberately excludes the quota: quota is a property of the BATCH and of a
 * counter that moves under you, so it gets its own function below rather than
 * being folded in per-file where it would produce N copies of one message.
 */
export function checkUploadFile(
    file: { name: string; size: number },
    limits: UploadLimits,
): string | null {
    if (limits.max_file_size_gb != null && file.size > limits.max_file_size_gb * GB_BYTES) {
        return `File exceeds the ${limits.max_file_size_gb} GB size limit for this workspace`;
    }
    const ext = extensionOf(file.name);
    const allowed = extensionList(limits.allowed_extensions);
    if (allowed.length > 0 && !allowed.includes(ext)) {
        return `File type ${ext || "(no extension)"} is not in the allowed list for this workspace`;
    }
    if (extensionList(limits.blocked_extensions).includes(ext)) {
        return `File type ${ext} is not allowed in this workspace`;
    }
    return null;
}

/**
 * Whether a batch would overrun the remaining space.
 *
 * A WARNING, never a gate, and the return type says so: `over` is how many
 * bytes past the line the batch goes, for a sentence the caller writes. The
 * number behind it is a 60-second-cached counter that another tab or another
 * device can move between the read and the upload, so refusing on it would
 * block uploads that would actually have succeeded. The server measures the
 * bytes it receives and owns the decision; this only exists so a user does not
 * queue 40 GB and discover the problem 39 GB in.
 */
export function checkBatchFitsQuota(
    totalBytes: number,
    limits: UploadLimits,
): { fits: true } | { fits: false; over: number } {
    const remaining = limits.storage_remaining_bytes;
    if (remaining == null || totalBytes <= remaining) return { fits: true };
    return { fits: false, over: totalBytes - remaining };
}

/**
 * One sentence for a pile of rejections.
 *
 * Forty blocked files must not produce forty toasts, and a list of forty names
 * is not more useful than a count. The dominant reason is named in full because
 * it is the actionable part; the rest are counted. Lives here rather than in
 * each client because "what the user is told when a batch is refused" is the
 * same product decision on every surface.
 */
export function summariseRejections(rejected: { name: string; reason: string }[]): string {
    if (rejected.length === 0) return "";
    const byReason = new Map<string, number>();
    for (const r of rejected) byReason.set(r.reason, (byReason.get(r.reason) ?? 0) + 1);
    const sorted = [...byReason.entries()].sort((a, b) => b[1] - a[1]);
    const [topReason, topCount] = sorted[0];
    if (sorted.length === 1) {
        return rejected.length === 1
            ? `${rejected[0].name}: ${topReason}`
            : `${topReason} (${rejected.length} files)`;
    }
    const others = sorted.length - 1;
    return `${topReason} (${topCount} files), and ${others} other reason${others === 1 ? "" : "s"}`;
}

/* ── Share links ─────────────────────────────────────────────────────────── */

export interface SharePasswordContext {
    lockMode?: string | null;
    /** workspace_settings.force_share_password */
    forceSharePassword?: boolean;
}

/**
 * How many UTF-16 units of a link or lock password count toward its minimum
 * length: the ones left once control and invisible format characters are
 * removed and the ends are trimmed. Eight NUL bytes, or NULs between spaces,
 * used to pass the eight-character floor and produce a "protected" link that
 * anyone guessing an empty-looking password could open (bug bounty
 * 2026-11-28, report 05). The password is still stored exactly as typed; this
 * only decides whether it is long enough.
 */
export function visiblePasswordLength(password: string): number {
    // INVISIBLE_CHARS is the same set the name rules use (C0/C1 controls and
    // the zero-width and format characters), written out so every engine
    // that gets a copy of this file runs it unchanged.
    let kept = "";
    for (const c of password) if (!INVISIBLE_CHARS.test(c)) kept += c;
    return kept.trim().length;
}

/**
 * The rule `lib/share/create.ts` applies, in its order. An empty password is
 * legal unless full_lock or the workspace demands one; a non-empty password has
 * a floor. Pass what was typed, not what trimming leaves of it: whoever typed
 * spaces believes a password is set, and reading them as none opens the link.
 */
export function validateSharePassword(
    password: string | null | undefined,
    ctx: SharePasswordContext = {},
): string | null {
    const typed = password ?? "";
    const visible = visiblePasswordLength(typed);
    if (ctx.lockMode === "full_lock" && visible === 0) {
        return "Full lock mode requires a password";
    }
    if (ctx.forceSharePassword && visible === 0) {
        return "This workspace requires a password on all share links";
    }
    if (typed.length > 0 && visible < LIMITS.SHARE_PASSWORD_MIN) {
        return `Password must be at least ${LIMITS.SHARE_PASSWORD_MIN} characters`;
    }
    return null;
}

export function validateShareLockMode(mode: string | null | undefined): string | null {
    const m = mode ?? "none";
    return (SHARE_LOCK_MODES as readonly string[]).includes(m) ? null : "Invalid lock mode";
}

/**
 * The global ceiling only. A workspace's `share_max_expiry_days` clamps silently
 * on the server rather than refusing, so there is deliberately no message for it
 * - and a client cannot predict it without reading workspace settings.
 */
export function validateShareExpiryDays(days: number | null | undefined): string | null {
    if (days === null || days === undefined) return null;
    if (typeof days !== "number" || !Number.isFinite(days) || days < 0) {
        return "expires_in_days must be a positive number";
    }
    if (days > LIMITS.SHARE_MAX_EXPIRY_DAYS) {
        return `Expiry cannot be more than ${LIMITS.SHARE_MAX_EXPIRY_DAYS} days from now`;
    }
    return null;
}

/** Absolute-timestamp form of the same ceiling. `expiresAt` is Unix seconds. */
export function validateShareExpiryAt(
    expiresAt: number | null | undefined,
    nowSeconds: number,
): string | null {
    if (expiresAt === null || expiresAt === undefined) return null;
    if (!Number.isFinite(expiresAt)) return "Invalid expiry";
    if (expiresAt <= nowSeconds) return "Expiry must be in the future";
    if (expiresAt > nowSeconds + LIMITS.SHARE_MAX_EXPIRY_DAYS * 86_400) {
        return `Expiry cannot be more than ${LIMITS.SHARE_MAX_EXPIRY_DAYS} days from now`;
    }
    return null;
}

export function validateShareBundle(count: number): string | null {
    if (count === 0) return "Select at least one file";
    if (count > LIMITS.SHARE_MAX_BUNDLE_FILES) {
        return `Maximum ${LIMITS.SHARE_MAX_BUNDLE_FILES} files per share link`;
    }
    return null;
}

/* ── Comments ────────────────────────────────────────────────────────────── */

export function validateCommentBody(body: string): string | null {
    const trimmed = body.trim();
    if (trimmed.length === 0) return "Comment body is required";
    if (trimmed.length > LIMITS.COMMENT_BODY_MAX) {
        return `Comment too long (max ${LIMITS.COMMENT_BODY_MAX} characters)`;
    }
    return null;
}

/* ── Support tickets ─────────────────────────────────────────────────────── */

export function isTicketCategory(x: unknown): x is TicketCategory {
    return typeof x === "string" && (TICKET_CATEGORIES as readonly string[]).includes(x);
}

export function validateTicketSubject(subject: string): string | null {
    const trimmed = subject.trim();
    if (trimmed.length === 0) return "Subject is required";
    if (trimmed.length > LIMITS.TICKET_SUBJECT_MAX) {
        return "Subject too long (max 200 characters)";
    }
    return null;
}

export function validateTicketBody(body: string): string | null {
    const trimmed = body.trim();
    if (trimmed.length === 0) return "Message is required";
    if (trimmed.length > LIMITS.TICKET_BODY_MAX) {
        return "Message too long (max 10,000 characters)";
    }
    return null;
}

export function validateTicketCategory(category: string): string | null {
    return isTicketCategory(category) ? null : "Invalid category";
}

/* ── API keys ────────────────────────────────────────────────────────────── */

export function validateApiKeyName(name: string): string | null {
    const trimmed = name.trim();
    if (trimmed.length === 0) return "Name is required";
    if (trimmed.length > LIMITS.API_KEY_NAME_MAX) {
        return `Name must be ${LIMITS.API_KEY_NAME_MAX} characters or less`;
    }
    return null;
}

export function validateApiKeyScope(scope: string | null | undefined): string | null {
    const s = scope ?? "full";
    return (API_KEY_SCOPES as readonly string[]).includes(s) ? null : "Invalid scope";
}

export function validateApiKeySurfaces(surfaces: unknown): string | null {
    if (surfaces === undefined || surfaces === null) return null;
    if (!Array.isArray(surfaces)) return "surfaces must be an array of strings";
    const invalid = surfaces.filter(
        (s) => !(API_KEY_SURFACES as readonly string[]).includes(s as string),
    );
    if (invalid.length > 0) return `Invalid surfaces: ${invalid.join(", ")}`;
    return null;
}
