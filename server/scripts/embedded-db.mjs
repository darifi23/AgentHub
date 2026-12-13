// Local-dev PostgreSQL without Docker or a system install (dev only).
// Usage: npm run db:dev   (keep running; Ctrl+C stops it)
// Then in another terminal: DATABASE_URL=postgresql://agenthub:agenthub@localhost:55432/agenthub npm run db:push
// Production uses a real PostgreSQL via DATABASE_URL; this script is never used there.
import EmbeddedPostgres from 'embedded-postgres';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { embeddedPgInitdbFlags } from './pg-locale.mjs';
if(process.getuid && process.getuid()===0){
  console.error('PostgreSQL refuses to run as root. Run this as your normal user, or set DATABASE_URL to an existing PostgreSQL (e.g. a free Neon/Supabase database).');
  process.exit(1);
}
const dir=path.join(path.dirname(fileURLToPath(import.meta.url)),'..','.pgdata');
const pg=new EmbeddedPostgres({databaseDir:dir,user:'agenthub',password:'agenthub',port:55432,persistent:true,initdbFlags:embeddedPgInitdbFlags()});
try{await pg.initialise();}catch{/* already initialised */}
await pg.start();
try{await pg.createDatabase('agenthub');}catch{/* exists */}
console.log('Embedded PostgreSQL ready: postgresql://agenthub:agenthub@localhost:55432/agenthub');
console.log('Data dir:',dir,'— Ctrl+C to stop.');
process.on('SIGINT',async()=>{await pg.stop();process.exit(0);});
