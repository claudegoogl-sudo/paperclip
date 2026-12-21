/**
 * Shared attachment content-type configuration.
 *
 * By default a curated set of image/document/text/media types are allowed. Set the
 * `PAPERCLIP_ALLOWED_ATTACHMENT_TYPES` environment variable to a
 * comma-separated list of MIME types or wildcard patterns to replace the
 * allowed set for routes that use this allowlist. The value replaces the
 * defaults rather than adding to them, so include every type you still need.
 *
 * Examples:
 *   PAPERCLIP_ALLOWED_ATTACHMENT_TYPES=image/*,application/pdf
 *   PAPERCLIP_ALLOWED_ATTACHMENT_TYPES=image/*,application/pdf,text/*
 *
 * Supported pattern syntax:
 *   - Exact types:   "application/pdf"
 *   - Wildcards:     "image/*"  or  "application/vnd.openxmlformats-officedocument.*"
 */
export const DEFAULT_ALLOWED_TYPES: readonly string[] = [
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/webp",
  "image/gif",
  "image/heic",
  "image/heif",
  "image/heic-sequence",
  "image/heif-sequence",
  "audio/mpeg",
  "audio/mp4",
  "audio/ogg",
  "audio/wav",
  "audio/webm",
  "application/pdf",
  "application/zip",
  "text/markdown",
  "text/plain",
  "application/json",
  "text/csv",
  "text/html",
  "application/msword",
  "application/vnd.ms-excel",
  "application/vnd.ms-powerpoint",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  "application/vnd.oasis.opendocument.text",
  "application/vnd.oasis.opendocument.spreadsheet",
  "application/vnd.oasis.opendocument.presentation",
  "video/mp4",
  "video/webm",
  "video/quicktime",
  "video/x-m4v",
];

/**
 * SECURITY-CRITICAL: MIME allowlist for plugin-created attachments (`artifacts.create`).
 *
 * The human upload route trusts whatever MIME multer reports (it only
 * normalises, it does not allowlist). The plugin write path is more hostile —
 * a worker fully controls the declared `mimeType` — so it enforces this
 * explicit, single-source-of-truth allowlist: the curated human-facing set
 * ({@link DEFAULT_ALLOWED_TYPES}) plus the audio/voice types an inbound
 * messenger relay needs (Telegram voice notes are `audio/ogg`; other channels
 * use mp3/m4a/webm/wav). Anything outside this list is rejected before any
 * bytes are stored. Wildcards are intentionally avoided here: the list is exact
 * so the reachable type surface is auditable.
 *
 * `text/html` is excluded from the plugin set even though the human route
 * (`DEFAULT_ALLOWED_TYPES`) allows it: an inbound external relay has no need
 * for active/markup document types (stored-XSS surface), so dropping it
 * minimises the hostile-input surface.
 *
 * The SecurityEngineer ruling (2026-09-08) admitted three more families
 * for OPAQUE STORAGE on the plugin path:
 *  - `application/zip` (via `DEFAULT_ALLOWED_TYPES`): storage-only — the alias
 *    types `application/x-zip-compressed` / `application/x-zip` stay denied;
 *    the messenger layer normalises the alias before the host gate.
 *  - `text/csv` (via `DEFAULT_ALLOWED_TYPES`) and the exact
 *    `text/tab-separated-values`: formula-injection bait, so BOTH serving
 *    routes force `Content-Disposition: attachment` for plugin-created
 *    spreadsheet-bait assets — see {@link isSpreadsheetBaitPluginArtifact}.
 *
 * GUARDRAIL: plugin-artifact archives are opaque stored bytes only. No
 * consumer may extract, decompress, or render them without a new
 * SecurityEngineer ruling specifying bounded decompression (pattern:
 * `packages/shared/src/portability-zip.ts`).
 *
 * Also includes a broadened set of inert common-file types so
 * an operator can relay everyday documents, CAD models, photos and video through
 * the inbound messenger path: 3D geometry (STL/3MF/OBJ/STEP/glTF/PLY), office
 * documents (Word/Excel/PowerPoint/OpenDocument/RTF) and extra image formats
 * (TIFF/BMP/HEIC/HEIF). These are all static, non-executable payloads with no
 * active/markup/scripting surface, so they extend the auditable type set without
 * widening the hostile-input risk that the exclusion above (text/html, text/csv) guards against.
 * Common video containers (MP4/WebM/QuickTime) are already covered via
 * {@link DEFAULT_ALLOWED_TYPES} on this host lineage, so they are not re-listed.
 *
 * Deliberately NOT included pending SecurityEngineer ruling:
 * `image/svg+xml` (active-content/XSS) and the remaining archive containers
 * (gzip/7z/tar — zip-bomb / smuggling). Executables are never added.
 *
 * All entries are lowercase: {@link isAllowedPluginArtifactMimeType} lowercases
 * its input before matching, so case variants would be dead duplicates.
 */
const PLUGIN_ARTIFACT_EXCLUDED_DEFAULT_TYPES: readonly string[] = [
  "text/html",
];

export const PLUGIN_ARTIFACT_ALLOWED_MIME_TYPES: readonly string[] = [
  ...DEFAULT_ALLOWED_TYPES.filter((t) => !PLUGIN_ARTIFACT_EXCLUDED_DEFAULT_TYPES.includes(t)),
  "audio/ogg",
  "audio/mpeg",
  "audio/mp4",
  "audio/aac",
  "audio/webm",
  "audio/wav",
  "audio/x-wav",
  "audio/flac",
  // SE ruling (D2): tab-separated values join csv (admitted via
  // DEFAULT_ALLOWED_TYPES) for opaque operator-relay storage; both serving
  // routes force downloads for plugin-created spreadsheet-bait assets
  // (see isSpreadsheetBaitPluginArtifact).
  "text/tab-separated-values",
  // SE ruling: inert KiCad CAD exchange formats — static board/schematic
  // text with no executable or active-content surface.
  "application/x-kicad-pcb",
  "application/x-kicad-schematic",
  // Inert 3D / CAD geometry (static, non-executable).
  "model/stl",
  "application/vnd.ms-pki.stl",
  "application/sla",
  "model/x.stl-binary",
  "model/x.stl-ascii",
  "model/3mf",
  "application/vnd.ms-package.3dmanufacturing-3dmodel+xml",
  "model/obj",
  "model/step",
  "application/step",
  "model/gltf-binary",
  "model/gltf+json",
  "model/ply",
  // Inert office documents.
  "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  "application/vnd.oasis.opendocument.text",
  "application/vnd.oasis.opendocument.spreadsheet",
  "application/vnd.oasis.opendocument.presentation",
  "application/rtf",
  // Extra inert image formats (png/jpeg/webp/gif already in DEFAULT_ALLOWED_TYPES).
  "image/tiff",
  "image/bmp",
  "image/heic",
  "image/heif",
  // Video containers (mp4/webm/quicktime) are supplied by DEFAULT_ALLOWED_TYPES
  // on this fork.626 lineage, so they are intentionally not re-listed here (dedup).
];

/**
 * Whether `contentType` is permitted for a plugin-created attachment.
 * Exact, case-insensitive match against {@link PLUGIN_ARTIFACT_ALLOWED_MIME_TYPES}.
 */
export function isAllowedPluginArtifactMimeType(contentType: string): boolean {
  const ct = normalizeContentType(contentType);
  return PLUGIN_ARTIFACT_ALLOWED_MIME_TYPES.includes(ct);
}

/** Content types that spreadsheet applications interpret as formula-bearing. */
const SPREADSHEET_BAIT_PLUGIN_CONTENT_TYPES: readonly string[] = [
  "text/csv",
  "text/tab-separated-values",
];

/** Filename extensions treated as spreadsheet bait regardless of content type. */
const SPREADSHEET_BAIT_PLUGIN_EXTENSIONS: readonly string[] = [
  ".csv",
  ".tsv",
  ".xls",
  ".xlsx",
  ".xlsm",
  ".ods",
];

/**
 * SE-ruling (D2) spreadsheet-bait disposition guard for the serving routes.
 *
 * Returns true when a stored asset MUST be served as a download
 * (`Content-Disposition: attachment`) rather than inline: the asset is
 * plugin-created — its objectKey lives under the company's
 * `plugin-artifacts/` namespace — AND it looks like a spreadsheet, either by
 * normalized content type ({@link SPREADSHEET_BAIT_PLUGIN_CONTENT_TYPES}) or
 * by filename extension ({@link SPREADSHEET_BAIT_PLUGIN_EXTENSIONS}).
 *
 * csv/tsv admission to the plugin path makes formula-injection possible only
 * if a browser renders the bytes inline into a spreadsheet application, so
 * the plugin path is pinned to download-only. Human-upload serving is
 * intentionally unchanged: the objectKey namespace check scopes this guard to
 * plugin-created assets alone.
 */
export function isSpreadsheetBaitPluginArtifact(input: {
  companyId: string;
  objectKey: string;
  contentType: string | null | undefined;
  originalFilename: string | null | undefined;
}): boolean {
  if (!input.objectKey.startsWith(`${input.companyId}/plugin-artifacts/`)) {
    return false;
  }
  if (SPREADSHEET_BAIT_PLUGIN_CONTENT_TYPES.includes(normalizeContentType(input.contentType))) {
    return true;
  }
  const filename = (input.originalFilename ?? "").trim().toLowerCase();
  return SPREADSHEET_BAIT_PLUGIN_EXTENSIONS.some((ext) => filename.endsWith(ext));
}

export const DEFAULT_ATTACHMENT_CONTENT_TYPE = "application/octet-stream";
export const SVG_CONTENT_TYPE = "image/svg+xml";
export const GENERIC_ATTACHMENT_CONTENT_TYPES: readonly string[] = [
  "application/octet-stream",
  "binary/octet-stream",
  "application/x-binary",
];
export const INLINE_ATTACHMENT_TYPES: readonly string[] = [
  "image/*",
  "application/pdf",
  "text/plain",
  "text/markdown",
  "application/json",
  "text/csv",
  "video/mp4",
  "video/webm",
  "video/quicktime",
  "video/x-m4v",
];

/**
 * Parse a comma-separated list of MIME type patterns into a normalised array.
 * Returns the default image-only list when the input is empty or undefined.
 */
export function parseAllowedTypes(raw: string | undefined): string[] {
  if (!raw) return [...DEFAULT_ALLOWED_TYPES];
  const parsed = raw
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s.length > 0);
  return parsed.length > 0 ? parsed : [...DEFAULT_ALLOWED_TYPES];
}

/**
 * Check whether `contentType` matches any entry in `allowedPatterns`.
 *
 * Supports exact matches ("application/pdf") and wildcard / prefix
 * patterns ("image/*", "application/vnd.openxmlformats-officedocument.*").
 */
export function matchesContentType(contentType: string, allowedPatterns: string[]): boolean {
  const ct = contentType.toLowerCase();
  return allowedPatterns.some((pattern) => {
    if (pattern === "*") return true;
    if (pattern.endsWith("/*") || pattern.endsWith(".*")) {
      return ct.startsWith(pattern.slice(0, -1));
    }
    return ct === pattern;
  });
}

export function normalizeContentType(contentType: string | null | undefined): string {
  // Provider APIs commonly return a complete Content-Type header value (for
  // example Discord uses `text/plain; charset=utf-8`) while Paperclip's
  // allowlist and persisted asset metadata operate on the MIME essence. MIME
  // parameters do not change the media type, so normalize them away before
  // enforcing the allowlist. Invalid/empty essences still fail closed to the
  // generic binary type.
  const normalized = (contentType ?? "").split(";", 1)[0]!.trim().toLowerCase();
  return normalized || DEFAULT_ATTACHMENT_CONTENT_TYPE;
}

export function inferOfficeAttachmentContentTypeFromFilename(
  filename: string | null | undefined,
): string | null {
  const lower = (filename ?? "").trim().toLowerCase();
  if (lower.endsWith(".docx")) {
    return "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
  }
  if (lower.endsWith(".xlsx")) {
    return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
  }
  if (lower.endsWith(".pptx")) {
    return "application/vnd.openxmlformats-officedocument.presentationml.presentation";
  }
  if (lower.endsWith(".doc")) return "application/msword";
  if (lower.endsWith(".xls")) return "application/vnd.ms-excel";
  if (lower.endsWith(".ppt")) return "application/vnd.ms-powerpoint";
  if (lower.endsWith(".odt")) return "application/vnd.oasis.opendocument.text";
  if (lower.endsWith(".ods")) return "application/vnd.oasis.opendocument.spreadsheet";
  if (lower.endsWith(".odp")) return "application/vnd.oasis.opendocument.presentation";
  return null;
}

export function normalizeUploadAttachmentContentType(input: {
  contentType: string | null | undefined;
  originalFilename?: string | null;
  isAllowedContentType?: (contentType: string) => boolean;
}): string {
  const normalized = normalizeContentType(input.contentType);
  if (!GENERIC_ATTACHMENT_CONTENT_TYPES.includes(normalized)) return normalized;
  const inferred = inferOfficeAttachmentContentTypeFromFilename(input.originalFilename);
  if (!inferred) return normalized;
  if (input.isAllowedContentType && !input.isAllowedContentType(inferred)) return normalized;
  return inferred;
}

export function isInlineAttachmentContentType(contentType: string): boolean {
  return matchesContentType(contentType, [...INLINE_ATTACHMENT_TYPES]);
}

// ---------- Module-level singletons read once at startup ----------

const allowedPatterns: string[] = parseAllowedTypes(
  process.env.PAPERCLIP_ALLOWED_ATTACHMENT_TYPES,
);

/** Convenience wrapper using the process-level allowed list. */
export function isAllowedContentType(contentType: string): boolean {
  return matchesContentType(contentType, allowedPatterns);
}

/**
 * The one attachment size ceiling for this deployment. Every upload path —
 * assets, task attachments, cases, and company import — bounds itself by this
 * value, so an operator raises or lowers the limit in exactly one place.
 */
export const MAX_ATTACHMENT_BYTES =
  Number(process.env.PAPERCLIP_ATTACHMENT_MAX_BYTES) || 25 * 1024 * 1024;

export function normalizeIssueAttachmentMaxBytes(value: number | null | undefined): number {
  // Upstream removed the per-company attachment-limit column and the shared
  // DEFAULT_/MAX_COMPANY_ATTACHMENT_MAX_BYTES bounds with it, so the single
  // deployment-wide ceiling above is the only bound. Kept as a function so the
  // plugin artifact write path's ceiling hook keeps its shape.
  void value;
  return MAX_ATTACHMENT_BYTES;
}

const ATTACHMENT_SIZE_UNITS: readonly string[] = ["KB", "MB", "GB"];

/**
 * Render a byte count the way a person reading an error message expects it:
 * 1024-based steps under the conventional consumer labels, at most one decimal
 * place, and no trailing ".0". The default cap renders as "10 MB" rather than
 * "10485760 bytes". Sub-kilobyte values stay in bytes so a tiny configured cap
 * does not collapse to "0 KB".
 */
export function formatAttachmentSize(bytes: number): string {
  // Defensive: the cap itself can never be negative or NaN (`Number(env) || default`
  // falls back on both), but never render "NaN bytes" at a user.
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 bytes";
  if (bytes < 1024) return bytes === 1 ? "1 byte" : `${bytes} bytes`;

  let value = bytes / 1024;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < ATTACHMENT_SIZE_UNITS.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }

  // toFixed(1) then strip a trailing ".0": 10.5 -> "10.5", 10.0 -> "10".
  const rounded = value.toFixed(1).replace(/\.0$/, "");
  return `${rounded} ${ATTACHMENT_SIZE_UNITS[unitIndex]}`;
}
