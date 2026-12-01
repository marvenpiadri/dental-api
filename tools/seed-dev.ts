// DEVELOPMENT ONLY. Adds demo dentists, chairs, patients and appointments to an existing clinic; safe to run twice.
// Usage: SEED_DEV=yes node --env-file=.dev.vars tools/seed-dev.ts <clinic-id>
// Refuses without SEED_DEV=yes and when ENVIRONMENT is "production". Nothing in the Worker or in deploy runs it.
import { pgDb } from '../src/db/client.ts'
import { seedDevData } from '../src/admin/seed-dev.ts'

const clinicId = process.argv[2], { DATABASE_URL, SEED_DEV, ENVIRONMENT } = process.env
if (SEED_DEV !== 'yes' || ENVIRONMENT === 'production') { console.error('Refusing: this is a development tool. Set SEED_DEV=yes, and never run it against production.'); process.exit(1) }
if (!clinicId || !DATABASE_URL) { console.error('usage: SEED_DEV=yes seed-dev.ts <clinic-id> (DATABASE_URL must be set)'); process.exit(1) }
const db = pgDb(DATABASE_URL)
const { added } = await seedDevData(db, clinicId)
await db.end()
console.log(added ? `Added ${added} demo rows to clinic ${clinicId}.` : 'Nothing to add: the demo data is already there.')
