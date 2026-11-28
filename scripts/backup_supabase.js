import { createClient } from '@supabase/supabase-js';
import dotenv from 'dotenv';
import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';

dotenv.config();

const DEFAULT_TABLES = [
  'academic_years',
  'admission_cycles',
  'universities',
  'colleges',
  'courses',
  'branches',
  'users',
  'student_profile_fields',
  'student_profiles',
  'form_types',
  'admission_forms',
  'fee_structures',
  'fee_schemes',
  'merit_formulas',
  'merit_list_entries',
  'applications',
  'marks',
  'payments',
  'fee_receipts',
  'payment_gateways',
  'transactions',
  'documents',
  'admission_sequences',
  'receipt_sequences',
  'enrollment_sequences',
  'account_admissions',
  'student_transfer_history',
  'report_templates',
  'circulars',
  'inquiry_forms',
  'inquiries',
  'inquiry_preferences',
  'busseva_fees',
  'busseva_qr_configs',
  'busseva_receipt_sequences'
];

function showHelp() {
  console.log(`
Supabase Cloud to Local / Network Disk Backup Script
====================================================
Usage: node scripts/backup_supabase.js [options]

Options:
  --db                   Backup database only.
  --storage              Backup storage buckets only.
  --all                  Backup both database and storage (default).
  --out <path>           Destination folder (local or LAN/NAS path).
                         Overrides BACKUP_DIR in .env (default: ./backups).
  --method <type>        Database backup method:
                           auto - Use pg_dump if DATABASE_URL & pg_dump exist, else API (default)
                           dump - Force pg_dump (full Postgres schema + data + auth)
                           api  - Force paginated REST/Auth API JSON backup (no pg_dump needed)
                           both - Run both pg_dump and API JSON backup
  --concurrency <n>      Parallel storage file downloads (default: 5).
  --keep-days <n>        Delete DB backup snapshots older than N days (default: keep all).
  --prune-storage        Remove local storage files that no longer exist in cloud.
  --dry-run              Show what would be backed up without writing files.
  --help, -h             Show this help message.

Required Environment Variables (.env):
  PUBLIC_SUPABASE_URL         - Supabase Cloud URL
  SUPABASE_SERVICE_ROLE_KEY   - Supabase Cloud Service Role Key

Optional Environment Variables (.env):
  DATABASE_URL                - Direct Postgres connection string (for pg_dump)
  BACKUP_DIR                  - Default local/network destination directory
  BACKUP_RETENTION_DAYS       - Default snapshot retention days
`);
}

function parseArgs(argv) {
  const opts = {
    db: argv.includes('--db'),
    storage: argv.includes('--storage'),
    all: argv.includes('--all'),
    dryRun: argv.includes('--dry-run'),
    pruneStorage: argv.includes('--prune-storage'),
    help: argv.includes('--help') || argv.includes('-h'),
    outDir: process.env.BACKUP_DIR || path.join(process.cwd(), 'backups'),
    method: 'auto',
    concurrency: 5,
    keepDays: process.env.BACKUP_RETENTION_DAYS ? parseInt(process.env.BACKUP_RETENTION_DAYS, 10) : 0
  };

  if (!opts.db && !opts.storage) {
    opts.all = true;
  }
  if (opts.all) {
    opts.db = true;
    opts.storage = true;
  }

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--out' && argv[i + 1]) {
      opts.outDir = argv[++i];
    } else if (arg === '--method' && argv[i + 1]) {
      const m = argv[++i].toLowerCase();
      if (['auto', 'dump', 'api', 'both'].includes(m)) {
        opts.method = m;
      } else {
        throw new Error(`Invalid --method "${m}". Expected auto, dump, api, or both.`);
      }
    } else if (arg === '--concurrency' && argv[i + 1]) {
      const c = parseInt(argv[++i], 10);
      if (!Number.isFinite(c) || c < 1 || c > 20) {
        throw new Error(`Invalid --concurrency "${argv[i]}". Must be 1..20.`);
      }
      opts.concurrency = c;
    } else if (arg === '--keep-days' && argv[i + 1]) {
      const d = parseInt(argv[++i], 10);
      if (!Number.isFinite(d) || d < 0) {
        throw new Error(`Invalid --keep-days "${argv[i]}".`);
      }
      opts.keepDays = d;
    }
  }

  opts.outDir = path.resolve(opts.outDir);
  return opts;
}

function formatTimestamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return [
    date.getFullYear(),
    pad(date.getMonth() + 1),
    pad(date.getDate())
  ].join('-') + '_' + [
    pad(date.getHours()),
    pad(date.getMinutes()),
    pad(date.getSeconds())
  ].join('-');
}

function formatBytes(bytes) {
  if (!bytes) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  return `${(bytes / Math.pow(1024, i)).toFixed(2)} ${units[i]}`;
}

function isCommandAvailable(cmd) {
  try {
    execFileSync(cmd, ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function ensureDir(dirPath) {
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true });
  }
}

function safeJoinWithin(baseDir, relativePath) {
  const cleaned = relativePath.replace(/^[/\\]+/, '');
  const resolvedBase = path.resolve(baseDir);
  const target = path.resolve(resolvedBase, cleaned);
  if (target !== resolvedBase && !target.startsWith(resolvedBase + path.sep)) {
    throw new Error(`Unsafe storage path rejected: ${relativePath}`);
  }
  return target;
}

async function discoverTables(supabaseUrl, serviceKey) {
  try {
    const res = await fetch(`${supabaseUrl.replace(/\/$/, '')}/rest/v1/`, {
      headers: {
        apikey: serviceKey,
        Authorization: `Bearer ${serviceKey}`,
        Accept: 'application/openapi+json'
      }
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    const spec = await res.json();
    const paths = Object.keys(spec.paths || {});
    const definitions = spec.definitions || {};
    const tables = [];

    for (const p of paths) {
      if (p === '/' || p.startsWith('/rpc/')) continue;
      const name = p.slice(1);
      if (!name || name.includes('/')) continue;
      const props = definitions[name]?.properties || {};
      const orderCol = props.id ? 'id' : props.created_at ? 'created_at' : null;
      tables.push({ name, orderCol });
    }

    if (tables.length > 0) {
      tables.sort((a, b) => a.name.localeCompare(b.name));
      return tables;
    }
  } catch (err) {
    console.warn(`   OpenAPI table discovery failed (${err.message}); falling back to static table list.`);
  }

  return DEFAULT_TABLES.map((name) => ({ name, orderCol: 'id' }));
}

function runPgDump(remoteDbUrl, snapshotDir, dryRun) {
  console.log('\n--- Database Backup: pg_dump ---');
  if (!remoteDbUrl) {
    throw new Error('DATABASE_URL is not configured in .env');
  }
  if (!isCommandAvailable('pg_dump')) {
    throw new Error('pg_dump command is not installed or not in PATH');
  }

  const customDumpPath = path.join(snapshotDir, 'database.dump');
  const sqlDumpPath = path.join(snapshotDir, 'database_schema_and_data.sql');

  if (dryRun) {
    console.log(`   [Dry Run] Would execute pg_dump -> ${customDumpPath}`);
    return { method: 'pg_dump', files: [customDumpPath] };
  }

  ensureDir(snapshotDir);
  console.log(`   Dumping schemas (public, auth, storage) to ${customDumpPath}...`);
  execFileSync(
    'pg_dump',
    [
      remoteDbUrl,
      '--format=custom',
      '--compress=6',
      '--no-owner',
      '--no-privileges',
      '--schema=public',
      '--schema=auth',
      '--schema=storage',
      '--file',
      customDumpPath
    ],
    { stdio: 'inherit' }
  );

  const stat = fs.statSync(customDumpPath);
  console.log(`   pg_dump complete (${formatBytes(stat.size)}).`);
  return {
    method: 'pg_dump',
    files: [{ path: customDumpPath, size: stat.size }],
    plainSqlHint: `To convert to plain SQL later: pg_restore -f "${sqlDumpPath}" "${customDumpPath}"`
  };
}

async function fetchAllRows(supabase, tableName, orderCol) {
  const pageSize = 1000;
  let from = 0;
  const rows = [];

  while (true) {
    let query = supabase.from(tableName).select('*').range(from, from + pageSize - 1);
    if (orderCol) {
      query = query.order(orderCol, { ascending: true });
    }

    const { data, error } = await query;
    if (error) {
      throw new Error(error.message);
    }
    if (!data || data.length === 0) {
      break;
    }

    rows.push(...data);
    if (data.length < pageSize) {
      break;
    }
    from += pageSize;
  }

  return rows;
}

async function fetchAllAuthUsers(supabase) {
  const perPage = 1000;
  let page = 1;
  const allUsers = [];

  while (true) {
    const { data, error } = await supabase.auth.admin.listUsers({ page, perPage });
    if (error) {
      throw new Error(error.message);
    }
    const users = data?.users || [];
    allUsers.push(...users);
    if (users.length < perPage) {
      break;
    }
    page++;
  }

  return allUsers;
}

async function runApiDbBackup(supabase, supabaseUrl, serviceKey, snapshotDir, dryRun) {
  console.log('\n--- Database Backup: API JSON Snapshot ---');
  const tables = await discoverTables(supabaseUrl, serviceKey);
  console.log(`   Discovered ${tables.length} public tables.`);

  if (dryRun) {
    console.log(`   [Dry Run] Would back up auth.users + ${tables.length} tables to ${snapshotDir}`);
    return { method: 'api', tableCount: tables.length, totalRows: 0, errors: [] };
  }

  const tablesDir = path.join(snapshotDir, 'tables');
  ensureDir(tablesDir);

  const manifest = {
    createdAt: new Date().toISOString(),
    sourceUrl: supabaseUrl,
    method: 'api',
    authUsersCount: 0,
    tables: {},
    errors: []
  };

  // 1. Backup Auth Users (paginated)
  try {
    console.log('   Backing up auth.users...');
    const authUsers = await fetchAllAuthUsers(supabase);
    fs.writeFileSync(path.join(snapshotDir, 'auth_users.json'), JSON.stringify(authUsers, null, 2));
    manifest.authUsersCount = authUsers.length;
    console.log(`   auth.users: ${authUsers.length} users saved.`);
  } catch (err) {
    console.error(`   [Error] auth.users backup failed: ${err.message}`);
    manifest.errors.push({ target: 'auth.users', error: err.message });
  }

  // 2. Backup every public table (paginated)
  let totalRows = 0;
  for (const { name, orderCol } of tables) {
    try {
      const rows = await fetchAllRows(supabase, name, orderCol);
      const outPath = path.join(tablesDir, `${name}.json`);
      fs.writeFileSync(outPath, JSON.stringify(rows, null, 2));
      manifest.tables[name] = { rows: rows.length, file: `tables/${name}.json` };
      totalRows += rows.length;
      console.log(`   ${name}: ${rows.length} rows`);
    } catch (err) {
      console.error(`   [Error] Table "${name}": ${err.message}`);
      manifest.errors.push({ target: name, error: err.message });
    }
  }

  fs.writeFileSync(path.join(snapshotDir, 'manifest.json'), JSON.stringify(manifest, null, 2));
  console.log(`   API database backup complete: ${totalRows} total rows across ${tables.length} tables.`);

  return {
    method: 'api',
    tableCount: tables.length,
    totalRows,
    authUsersCount: manifest.authUsersCount,
    errors: manifest.errors
  };
}

async function listAllBucketFiles(supabase, bucketId, folderPath = '') {
  const files = [];
  const limit = 100;
  let offset = 0;

  while (true) {
    const { data, error } = await supabase.storage.from(bucketId).list(folderPath, {
      limit,
      offset,
      sortBy: { column: 'name', order: 'asc' }
    });

    if (error) {
      throw new Error(error.message);
    }
    if (!data || data.length === 0) {
      break;
    }

    for (const item of data) {
      if (item.name === '.emptyFolderPlaceholder') continue;
      const isFolder = !item.id && !item.metadata;
      const fullPath = folderPath ? `${folderPath}/${item.name}` : item.name;

      if (isFolder) {
        const nested = await listAllBucketFiles(supabase, bucketId, fullPath);
        files.push(...nested);
      } else {
        files.push({
          path: fullPath,
          size: item.metadata?.size ?? null,
          updatedAt: item.updated_at || item.created_at || ''
        });
      }
    }

    if (data.length < limit) {
      break;
    }
    offset += limit;
  }

  return files;
}

async function downloadWithRetry(supabase, bucketName, filePath, retries = 3) {
  let lastError;
  for (let attempt = 1; attempt <= retries; attempt++) {
    const { data, error } = await supabase.storage.from(bucketName).download(filePath);
    if (!error && data) {
      return Buffer.from(await data.arrayBuffer());
    }
    lastError = error || new Error('Empty download response');
    if (attempt < retries) {
      await new Promise((r) => setTimeout(r, 500 * attempt));
    }
  }
  throw new Error(lastError.message || String(lastError));
}

async function runWithConcurrency(items, concurrency, worker) {
  let index = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (index < items.length) {
      const current = items[index++];
      await worker(current);
    }
  });
  await Promise.all(workers);
}

function walkLocalFiles(dir, baseDir = dir) {
  if (!fs.existsSync(dir)) return [];
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkLocalFiles(full, baseDir));
    } else {
      const rel = path.relative(baseDir, full).split(path.sep).join('/');
      results.push({ fullPath: full, relPath: rel });
    }
  }
  return results;
}

async function runStorageBackup(supabase, storageRootDir, opts) {
  console.log('\n--- Storage Backup (Incremental Mirror) ---');
  const { data: buckets, error: bucketsError } = await supabase.storage.listBuckets();
  if (bucketsError) {
    throw new Error(`Failed to list buckets: ${bucketsError.message}`);
  }

  if (!buckets || buckets.length === 0) {
    console.log('   No storage buckets found.');
    return { buckets: 0, downloaded: 0, skipped: 0, failed: 0, bytesDownloaded: 0 };
  }

  const manifestPath = path.join(storageRootDir, '.storage_manifest.json');
  let manifest = { buckets: {} };
  if (fs.existsSync(manifestPath)) {
    try {
      manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    } catch {
      console.warn('   Could not parse existing .storage_manifest.json; rebuilding manifest.');
    }
  }

  const summary = {
    buckets: buckets.length,
    downloaded: 0,
    skipped: 0,
    pruned: 0,
    failed: 0,
    bytesDownloaded: 0
  };

  if (!opts.dryRun) {
    ensureDir(storageRootDir);
    fs.writeFileSync(
      path.join(storageRootDir, 'buckets_metadata.json'),
      JSON.stringify(buckets, null, 2)
    );
  }

  for (const bucket of buckets) {
    console.log(`\n   Bucket: "${bucket.name}" (public: ${bucket.public})`);
    const bucketDir = path.join(storageRootDir, bucket.name);
    const prevBucketManifest = manifest.buckets[bucket.name] || {};
    const nextBucketManifest = { ...prevBucketManifest };

    let remoteFiles;
    try {
      remoteFiles = await listAllBucketFiles(supabase, bucket.name);
    } catch (err) {
      console.error(`   [Error] Listing "${bucket.name}": ${err.message}`);
      summary.failed++;
      continue;
    }
    console.log(`   Found ${remoteFiles.length} remote file(s).`);

    const toDownload = [];
    const remotePathSet = new Set();

    for (const file of remoteFiles) {
      remotePathSet.add(file.path);
      const localPath = safeJoinWithin(bucketDir, file.path);
      const prevMeta = prevBucketManifest[file.path];
      const localExists = fs.existsSync(localPath);
      const localSize = localExists ? fs.statSync(localPath).size : -1;

      const matchesSize = file.size === null || localSize === file.size;
      const matchesUpdated = !prevMeta || !file.updatedAt || prevMeta.updatedAt === file.updatedAt;

      if (localExists && matchesSize && matchesUpdated) {
        summary.skipped++;
        nextBucketManifest[file.path] = { size: localSize, updatedAt: file.updatedAt };
      } else {
        toDownload.push({ ...file, localPath });
      }
    }

    console.log(`   To download: ${toDownload.length}, unchanged/skipped: ${remoteFiles.length - toDownload.length}`);

    if (!opts.dryRun && toDownload.length > 0) {
      await runWithConcurrency(toDownload, opts.concurrency, async (file) => {
        try {
          const buf = await downloadWithRetry(supabase, bucket.name, file.path);
          ensureDir(path.dirname(file.localPath));
          fs.writeFileSync(file.localPath, buf);
          summary.downloaded++;
          summary.bytesDownloaded += buf.length;
          nextBucketManifest[file.path] = { size: buf.length, updatedAt: file.updatedAt };
          console.log(`   [OK] ${bucket.name}/${file.path} (${formatBytes(buf.length)})`);
        } catch (err) {
          summary.failed++;
          console.error(`   [Error] ${bucket.name}/${file.path}: ${err.message}`);
        }
      });
    } else if (opts.dryRun && toDownload.length > 0) {
      summary.downloaded += toDownload.length;
      for (const f of toDownload) {
        console.log(`   [Dry Run] Would download: ${bucket.name}/${f.path} (${formatBytes(f.size || 0)})`);
      }
    }

    if (opts.pruneStorage && fs.existsSync(bucketDir)) {
      const localFiles = walkLocalFiles(bucketDir);
      for (const lf of localFiles) {
        if (!remotePathSet.has(lf.relPath)) {
          if (opts.dryRun) {
            console.log(`   [Dry Run] Would prune deleted remote file: ${bucket.name}/${lf.relPath}`);
          } else {
            fs.unlinkSync(lf.fullPath);
            delete nextBucketManifest[lf.relPath];
            summary.pruned++;
            console.log(`   [Pruned] ${bucket.name}/${lf.relPath}`);
          }
        }
      }
    }

    manifest.buckets[bucket.name] = nextBucketManifest;
  }

  if (!opts.dryRun) {
    manifest.lastRunAt = new Date().toISOString();
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
  }

  return summary;
}

function cleanupOldSnapshots(dbRootDir, keepDays, dryRun) {
  if (!keepDays || keepDays <= 0 || !fs.existsSync(dbRootDir)) return;
  const cutoffMs = Date.now() - keepDays * 24 * 60 * 60 * 1000;
  const entries = fs.readdirSync(dbRootDir, { withFileTypes: true });

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dirPath = path.join(dbRootDir, entry.name);
    const stat = fs.statSync(dirPath);
    if (stat.mtimeMs < cutoffMs) {
      if (dryRun) {
        console.log(`   [Dry Run] Would remove old DB snapshot: ${dirPath}`);
      } else {
        fs.rmSync(dirPath, { recursive: true, force: true });
        console.log(`   Removed expired DB snapshot (> ${keepDays} days): ${entry.name}`);
      }
    }
  }
}

async function main() {
  const startTime = Date.now();
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`Argument Error: ${err.message}`);
    process.exit(1);
  }

  if (opts.help) {
    showHelp();
    process.exit(0);
  }

  const supabaseUrl = process.env.PUBLIC_SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const remoteDbUrl = process.env.DATABASE_URL;

  if (!supabaseUrl || !serviceKey) {
    console.error('Error: PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be set in .env');
    process.exit(1);
  }

  console.log('Supabase Cloud Backup');
  console.log('=====================');
  console.log(`Source URL  : ${supabaseUrl}`);
  console.log(`Target Dir  : ${opts.outDir}`);
  console.log(`Dry Run     : ${opts.dryRun ? 'YES' : 'NO'}`);

  const supabase = createClient(supabaseUrl, serviceKey, {
    auth: { persistSession: false }
  });

  const dbRootDir = path.join(opts.outDir, 'db');
  const storageRootDir = path.join(opts.outDir, 'storage');
  let hasErrors = false;

  if (opts.db) {
    const timestamp = formatTimestamp();
    const snapshotDir = path.join(dbRootDir, timestamp);
    const canPgDump = Boolean(remoteDbUrl) && isCommandAvailable('pg_dump');

    let useDump = false;
    let useApi = false;

    if (opts.method === 'dump') {
      useDump = true;
    } else if (opts.method === 'api') {
      useApi = true;
    } else if (opts.method === 'both') {
      useDump = true;
      useApi = true;
    } else {
      // auto
      useDump = canPgDump;
      useApi = !canPgDump;
      if (!canPgDump) {
        console.log(
          '\nNote: pg_dump or DATABASE_URL not detected; using paginated API JSON backup mode.'
        );
      }
    }

    if (useDump) {
      try {
        const res = runPgDump(remoteDbUrl, snapshotDir, opts.dryRun);
        if (res.plainSqlHint) console.log(`   ${res.plainSqlHint}`);
      } catch (err) {
        console.error(`pg_dump backup failed: ${err.message}`);
        hasErrors = true;
        if (opts.method === 'dump') process.exitCode = 1;
      }
    }

    if (useApi) {
      const apiRes = await runApiDbBackup(supabase, supabaseUrl, serviceKey, snapshotDir, opts.dryRun);
      if (apiRes.errors && apiRes.errors.length > 0) {
        hasErrors = true;
      }
    }

    cleanupOldSnapshots(dbRootDir, opts.keepDays, opts.dryRun);
  }

  if (opts.storage) {
    try {
      const storageSummary = await runStorageBackup(supabase, storageRootDir, opts);
      console.log(
        `\nStorage Summary: ${storageSummary.buckets} bucket(s), ` +
        `${storageSummary.downloaded} downloaded (${formatBytes(storageSummary.bytesDownloaded)}), ` +
        `${storageSummary.skipped} skipped, ${storageSummary.failed} failed` +
        (opts.pruneStorage ? `, ${storageSummary.pruned} pruned` : '')
      );
      if (storageSummary.failed > 0) hasErrors = true;
    } catch (err) {
      console.error(`Storage backup failed: ${err.message}`);
      hasErrors = true;
    }
  }

  const elapsedSec = ((Date.now() - startTime) / 1000).toFixed(1);
  console.log(`\nBackup finished in ${elapsedSec}s${hasErrors ? ' (with warnings/errors)' : ''}.`);
  if (hasErrors) process.exitCode = 1;
}

main().catch((err) => {
  console.error('Fatal backup error:', err);
  process.exit(1);
});
