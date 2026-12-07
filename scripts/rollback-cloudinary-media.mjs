import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createClient } from '@supabase/supabase-js';
import { decryptMediaBackup, getOriginalMediaBytes, verifyMediaBackupEnvelope } from './cloudinary-media-backup.mjs';
import { matchesMigratedReference, rollbackOne } from './migrate-media-to-cloudinary.mjs';

const PROJECT_REF = 'ibwigplqdqydtoiasplt';
const TABLE = { product: 'product_images', category: 'categories', feedback: 'customer_feedback_images', ugc: 'ugc_videos' };

function parseArgs(args) {
  let backupPath = null;
  let only = null;
  let apply = false;
  let confirmProjectRef = null;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--backup') backupPath = args[++i] ?? null;
    else if (args[i] === '--only') only = args[++i] ?? null;
    else if (args[i] === '--apply') apply = true;
    else if (args[i] === '--confirm-project-ref') confirmProjectRef = args[++i] ?? null;
    else if (args[i] === '--help' || args[i] === '-h') return { help: true };
    else throw new Error(`Unknown argument: ${args[i]}`);
  }
  if (!backupPath || !only || !/^(product|category|feedback|ugc):[0-9a-f-]{36}$/i.test(only)) {
    throw new Error('Usage requires --backup <file> and --only kind:record-uuid.');
  }
  if (apply && confirmProjectRef !== PROJECT_REF) throw new Error('Apply requires explicit confirmation of the backup project ref.');
  return { backupPath: resolve(backupPath), only, apply };
}

function loadEnv() {
  try {
    for (const line of readFileSync(resolve(process.cwd(), '.env.local'), 'utf8').split(/\r?\n/)) {
      const match = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
      if (match && !process.env[match[1]]) process.env[match[1]] = match[2].replace(/^['"]|['"]$/g, '');
    }
  } catch { /* Environment may be provided by the caller. */ }
}

function backupRow(backup, kind, id) {
  const collection = { product: 'product_images', category: 'categories', feedback: 'customer_feedback_images', ugc: 'ugc_videos' }[kind];
  return backup.database[collection].find((row) => row.id === id) ?? null;
}

async function run() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log('Rollback defaults to read-only planning. Require --apply --confirm-project-ref ibwigplqdqydtoiasplt for a single-record conditional update.');
    return;
  }
  const [kind, id] = args.only.split(':');
  const encrypted = readFileSync(args.backupPath);
  const backup = decryptMediaBackup(encrypted);
  encrypted.fill(0);
  const backupCheck = verifyMediaBackupEnvelope(backup, PROJECT_REF);
  const originalRow = backupRow(backup, kind, id);
  if (!originalRow) throw new Error('Selected record is absent from the verified backup.');
  const sourceBytes = getOriginalMediaBytes(backup, kind, originalRow);
  try {
    loadEnv();
    const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
    const cloudName = process.env.CLOUDINARY_CLOUD_NAME;
    if (!url || !serviceKey || new URL(url).hostname.split('.')[0] !== PROJECT_REF) {
      throw new Error('Supabase project configuration does not match the backup.');
    }
    if (!cloudName) throw new Error('Cloudinary account configuration is missing.');
    const db = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
    const { data: currentRow, error } = await db.from(TABLE[kind]).select('*').eq('id', id).maybeSingle();
    if (error) throw new Error(`Unable to read current ${kind} reference (${error.code ?? 'database error'}).`);
    const matches = matchesMigratedReference({ kind, originalRow, currentRow, sourceBytes, cloudName });
    if (!matches) {
      console.log(JSON.stringify({ mode: args.apply ? 'apply' : 'dry-run', kind, backupVerified: true, counts: backupCheck.counts, restorable: false, reason: 'current-reference-does-not-match-this-migration' }));
      return;
    }
    if (!args.apply) {
      console.log(JSON.stringify({ mode: 'dry-run', kind, backupVerified: true, counts: backupCheck.counts, restorable: true }));
      return;
    }
    const result = await rollbackOne({ kind, originalRow, currentRow, sourceBytes, cloudName, db });
    console.log(JSON.stringify({ mode: 'apply', kind, backupVerified: true, restored: result.restored, reason: result.reason }));
  } finally {
    sourceBytes.fill(0);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  run().catch((error) => { console.error(error.message); process.exitCode = 1; });
}
