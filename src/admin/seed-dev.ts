import type { Db } from '../db/client.ts'
import { nextSeq, patientNumber } from '../lib/numbering.ts'
import { toDb } from '../lib/time.ts'

// Fixed ids: running the seed twice finds its own rows and adds nothing.
const ID = (n: number) => `5eed0000-0000-4000-8000-${String(n).padStart(12, '0')}`
const DENTISTS = [{ id: ID(1), name: 'Dr Demo One', specialty: 'General dentistry', color: '#2563eb' }, { id: ID(2), name: 'Dr Demo Two', specialty: 'Orthodontics', color: '#16a34a' }]
const CHAIRS = [{ id: ID(11), name: 'Chair 1', color: '#0ea5e9' }, { id: ID(12), name: 'Chair 2', color: '#f59e0b' }]
const PATIENTS = [
  { id: ID(21), name: 'Demo Patient A', phone: '+212600000001', sex: 'female' }, { id: ID(22), name: 'Demo Patient B', phone: '+212600000002', sex: 'male' },
  { id: ID(23), name: 'Demo Patient C', phone: '+212600000003', sex: 'female' }, { id: ID(24), name: 'Demo Patient D', phone: '+212600000004', sex: 'male' },
]
/** Appointments sit on the 3 days after `now`, 09:00 UTC onward, so a fresh seed always shows upcoming visits. */
const APPTS = [
  { id: ID(31), patient: 0, dentist: 0, chair: 0, day: 1, hour: 9, type: 'consultation' }, { id: ID(32), patient: 1, dentist: 0, chair: 0, day: 1, hour: 10, type: 'cleaning' },
  { id: ID(33), patient: 2, dentist: 1, chair: 1, day: 2, hour: 9, type: 'consultation' }, { id: ID(34), patient: 3, dentist: 1, chair: 1, day: 3, hour: 11, type: 'follow-up' },
]

/**
 * Development demo data for an existing clinic: 2 dentists, 2 chairs, 4 patients, 4 appointments.
 * Idempotent (fixed ids, rows that exist are skipped). Never imported by the Worker; only tools/seed-dev.ts calls it.
 */
export async function seedDevData(db: Db, clinicId: string, now = Date.now()): Promise<{ added: number }> {
  let added = 0
  await db.tx(async (q) => {
    const has = async (table: 'dentist_profile' | 'chair' | 'patient' | 'appointment', id: string) => (await q.rows(`SELECT 1 FROM ${table} WHERE id = $1`, [id])).length > 0
    const clinic = await q.rows<{ id: string }>('SELECT id FROM clinic WHERE id = $1', [clinicId])
    if (!clinic.length) throw new Error('clinic not found')
    const t = toDb(now)
    for (const d of DENTISTS) if (!(await has('dentist_profile', d.id))) { await q.run('INSERT INTO dentist_profile (id, clinic_id, name, specialty, color) VALUES ($1, $2, $3, $4, $5)', [d.id, clinicId, d.name, d.specialty, d.color]); added++ }
    for (const c of CHAIRS) if (!(await has('chair', c.id))) { await q.run('INSERT INTO chair (id, clinic_id, name, color) VALUES ($1, $2, $3, $4)', [c.id, clinicId, c.name, c.color]); added++ }
    for (const p of PATIENTS) if (!(await has('patient', p.id))) {
      await q.run('INSERT INTO patient (id, clinic_id, number, full_name, search_name, phone, sex, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)', [p.id, clinicId, patientNumber(await nextSeq(q, clinicId, 'patient')), p.name, p.name.toLowerCase(), p.phone, p.sex, t]); added++
    }
    const day0 = Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth(), new Date(now).getUTCDate())
    for (const a of APPTS) if (!(await has('appointment', a.id))) {
      const start = day0 + a.day * 864e5 + a.hour * 36e5
      await q.run('INSERT INTO appointment (id, clinic_id, patient_id, dentist_id, chair_id, type, start_at, end_at, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $9)',
        [a.id, clinicId, PATIENTS[a.patient].id, DENTISTS[a.dentist].id, CHAIRS[a.chair].id, a.type, toDb(start), toDb(start + 30 * 6e4), t]); added++
    }
  })
  return { added }
}
