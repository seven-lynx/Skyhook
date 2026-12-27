/**
 * promote.js - re-decide `approved` for rows the upload held back.
 *
 * The upload writes a held row with `approved = false`, and its upsert uses `ignoreDuplicates`, so
 * a second upload cannot flip that column: the row is stuck at false no matter what the local
 * database says afterwards. This verb is the way back - it reads the target's own `url_tags` and
 * `url_quality` for the rows the target still holds as unapproved, applies exactly the gate the
 * upload applies, and updates the `approved` column alone. Nothing else about the row changes.
 *
 * The decision is read-only against the target; the only write is `approved = true` for a row that
 * now passes. `--dry-run` prints the same counts and writes nothing.
 */
const CHUNK = 25;

/**
 * `--max` on a verb that writes is absent or a whole number of rows. A typo is not "no bound":
 * `parseInt("50x")` is 50 and `parseInt("abc") || null` is null, which on this verb means "every
 * row". Anything that is not a positive integer is refused before a single request is made.
 */
export function parseMax(raw) {
  const text = String(raw ?? "").trim();
  if (!/^[1-9][0-9]*$/.test(text)) {
    throw new Error(`--max must be a whole number of rows, 1 or more (got "${String(raw ?? "").trim()}")`);
  }
  return Number(text);
}

/** The gate the upload applies, applied here to the target's own rows. */
export function meetsGate({ tags, quality, vocab }) {
  if (!vocab) return false;                                   // cannot verify the vocabulary
  if (!Array.isArray(tags) || !tags.some((slug) => vocab.has(slug))) return false;
  if (!quality) return false;                                 // never assessed
  if (typeof quality.quality_score !== "number" || quality.quality_score <= 2) return false;
  if (quality.is_spam || quality.is_parked || quality.is_paywalled || quality.is_thin || quality.is_broken) return false;
  return true;
}

/**
 * @param {object} opts
 * @param {object} opts.sb        a Supabase client (or a stub in tests)
 * @param {object} opts.db        better-sqlite3 handle on the offline DB
 * @param {boolean} [opts.dryRun]
 * @param {number} [opts.max]     stop after this many promotions
 * @returns {Promise<{uploaded:number, held:number, promoted:number, skipped:object, dryRun:boolean}>}
 */
export async function promoteHeld({ sb, db, dryRun = false, max = null }) {
  const uploadedIds = db.prepare("SELECT id FROM urls WHERE is_staged = 0 ORDER BY id").all().map((r) => r.id);

  const held = [];
  for (let i = 0; i < uploadedIds.length; i += CHUNK) {
    const chunk = uploadedIds.slice(i, i + CHUNK);
    const { data, error } = await sb.from("urls").select("id").in("id", chunk).eq("approved", false);
    if (error) throw new Error(`Reading unapproved rows failed: ${error.message}`);
    for (const r of data || []) held.push(r.id);
  }

  const { data: tagRows, error: tagError } = await sb.from("tags").select("id, slug");
  if (tagError) throw new Error(`Reading the tag vocabulary failed: ${tagError.message}`);
  const slugById = new Map((tagRows || []).map((t) => [t.id, t.slug]));
  const vocab = new Set(slugById.values());

  const skipped = { untagged: 0, unassessed: 0, lowScore: 0, flagged: 0 };
  let promoted = 0;
  for (const id of held) {
    if (max && promoted >= max) break;
    const [{ data: tagLinks, error: tErr }, { data: qRows, error: qErr }] = await Promise.all([
      sb.from("url_tags").select("tag_id").eq("url_id", id),
      sb.from("url_quality").select("*").eq("url_id", id),
    ]);
    if (tErr) throw new Error(`Reading tags for ${id} failed: ${tErr.message}`);
    if (qErr) throw new Error(`Reading quality for ${id} failed: ${qErr.message}`);
    const slugs = (tagLinks || []).map((t) => slugById.get(t.tag_id)).filter(Boolean);
    const quality = (qRows || [])[0] ?? null;

    // The counts name why a row stays held, so a second pass can be aimed instead of repeated.
    if (!slugs.length) { skipped.untagged++; continue; }
    if (!quality) { skipped.unassessed++; continue; }
    if (quality.quality_score <= 2) { skipped.lowScore++; continue; }
    if (quality.is_spam || quality.is_parked || quality.is_paywalled || quality.is_thin || quality.is_broken) {
      skipped.flagged++; continue;
    }
    if (!meetsGate({ tags: slugs, quality, vocab })) { skipped.flagged++; continue; }

    if (!dryRun) {
      const { error } = await sb.from("urls").update({ approved: true }).eq("id", id);
      if (error) throw new Error(`Promoting ${id} failed: ${error.message}`);
    }
    promoted++;
  }

  return { uploaded: uploadedIds.length, held: held.length, promoted, skipped, dryRun };
}
