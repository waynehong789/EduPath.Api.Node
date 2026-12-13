// Run only against a fresh disposable PostgreSQL 16 container with seeded empty08.
import {execFileSync} from 'node:child_process';
import {cpSync, mkdtempSync, readdirSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import assert from 'node:assert/strict';

const container = process.argv[2];
assert.match(container, /^edupath-p08-[a-z0-9]+$/);
assert.equal(process.env.EDUPATH_DISPOSABLE_DB,'yes');
const port = execFileSync('docker',['port',container,'5432/tcp'],{encoding:'utf8'}).trim();
assert.match(port,/^127\.0\.0\.1:\d+$/);
const run = (...args)=>execFileSync('docker',['exec',container,...args],{encoding:'utf8'});
const sql = (db,query)=>run('psql','-U','postgres','-d',db,'-At','-v','ON_ERROR_STOP=1','-c',query);
const deploy = schema=>execFileSync(process.execPath,['node_modules/prisma/build/index.js','migrate','deploy','--schema',schema],
 {stdio:'inherit',env:{...process.env,DATABASE_URL:'postgresql://postgres@'+port+'/old08'}});
const dir=mkdtempSync(join(tmpdir(),'phase08-'));
try {
 run('createdb','-U','postgres','old08');
 cpSync('prisma/schema.prisma',join(dir,'schema.prisma'));
 const migrations=readdirSync('prisma/migrations').filter(v=>v.startsWith('202611')).sort();
 assert.equal(migrations.length,7);
 for(const name of [...migrations,'migration_lock.toml'])
  cpSync(join('prisma/migrations',name),join(dir,'migrations',name),{recursive:true});
 deploy(join(dir,'schema.prisma'));
 for(const table of ['ReadingGroup','Question']){
  const fields=sql('old08',`SELECT string_agg(quote_ident(column_name),',' ORDER BY ordinal_position)
    FROM information_schema.columns WHERE table_schema='public' AND table_name='${table}'`).trim();
  sql('empty08',`COPY (SELECT ${fields} FROM "${table}") TO '/tmp/${table}.csv' CSV`);
  sql('old08',`COPY "${table}" (${fields}) FROM '/tmp/${table}.csv' CSV`);
 }
 const snapshot=db=>sql(db,`SELECT id,"legacyId","contentHash",revision,"reviewState","readingGroupId" FROM "Question" ORDER BY id;
  SELECT id,"contentHash" FROM "ReadingGroup" ORDER BY id`);
 const before=snapshot('old08');
 assert.equal(before.trim().split('\n').length,165);
 run('pg_dump','-U','postgres','-Fc','-f','/tmp/old08.dump','old08');
 deploy('prisma/schema.prisma');
 assert.ok(snapshot('old08')===before);
 assert.equal(sql('old08',`SELECT count(*) FROM "Question" WHERE visibility='SYSTEM' AND "ownerId" IS NULL`).trim(),'161');
 run('createdb','-U','postgres','restore08');
 run('pg_restore','-U','postgres','-e','-d','restore08','/tmp/old08.dump');
 assert.ok(snapshot('restore08')===before);
 assert.equal(sql('restore08','SELECT count(*) FROM _prisma_migrations').trim(),'7');
 console.log('Upgrade and restore verified for 161 questions and 4 reading groups.');
} finally {
 rmSync(dir,{recursive:true,force:true});
}
