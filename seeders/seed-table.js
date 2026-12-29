/**
 * seed-table.js - Table Runner seeder
 * Access: RSS feed -> Sitemap -> Wayback
 * Description: Runs the row of config/seeder-sources.json that --source names.
 *
 * Not a source of its own: discovery skips this file and lists each table row in its place, so a
 * run reaches it only through the engine's `--source <slug>`, or by hand as
 * `node seeders/seed-table.js --source <slug>`. The row supplies the domain, the feed (or the
 * sitemap tiers when there is none), the article path, the category and the score.
 */
import { runTableSeeder } from "skyhook";

await runTableSeeder();
