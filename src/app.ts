import { Hono } from 'hono'
import { authRoutes } from './auth/routes'
import { teamRoutes } from './team/routes'
import { resourceRoutes } from './team/resources'
import { patientRoutes } from './patients/routes'
import { appointmentRoutes } from './appointments/routes'
import { billingRoutes } from './billing/routes'
import { clinicalRoutes } from './clinical/routes'
import { filesRoutes } from './files/routes'
import { prescriptionRoutes } from './prescriptions/routes'
import { settingsRoutes } from './settings/routes'
import { whatsappRoutes } from './settings/whatsapp'
import { recordRoutes } from './records/routes'
import { practiceRoutes } from './practice/routes'
import { visitRoutes } from './visits/routes'
import { libraryRoutes } from './library/routes'
import { mergeRoutes } from './patients/merge'
import { reportRoutes } from './reports/routes'
import { publicRoutes } from './public/routes'
import { adminRoutes } from './admin/routes'
import { pgDb } from './db/client'
import { s3Store, unconfiguredStore } from './files/store'
import { httpPasswordService, unconfiguredPasswords } from './auth/password-service'
import { ApiError, fail } from './http/errors'
import { base, security } from './http/middleware'
import type { AppEnv, Deps } from './http/context'

export function createApp(deps: Deps = { db: (env) => pgDb(env.DATABASE_URL ?? ''), files: (env) => s3Store(env), passwords: (env) => httpPasswordService({ url: env.PASSWORD_SERVICE_URL }) }) {
  const app = new Hono<AppEnv>()
  app.use('*', base(deps), ...security)
  app.get('/health', (c) => c.json({ ok: true, service: 'dontalist-api' }))
  // Is this deployment able to serve sign-in? Only booleans: which dependency is configured and whether the database answers. No values, no errors.
  app.get('/health/ready', async (c) => {
    // Only a coarse reason, never a message: 'not_configured' (no DATABASE_URL), or the driver/network error code (28P01 bad password, ENOTFOUND, ETIMEDOUT, ...).
    let databaseError: string | undefined
    try { await c.get('db').rows('SELECT 1') } catch (e) { const code = (e as { code?: unknown; cause?: { code?: unknown } }); databaseError = /not configured/.test(e instanceof Error ? e.message : '') ? 'not_configured' : String(code.code ?? code.cause?.code ?? /^(\w{5}):/.exec(e instanceof Error ? e.message : '')?.[1] ?? 'unknown').slice(0, 24) }
    const database = databaseError === undefined
    const passwordService = c.get('passwords') !== unconfiguredPasswords, files = c.get('files') !== unconfiguredStore
    const ok = database && passwordService
    return c.json({ ok, database, ...(databaseError ? { databaseError } : {}), passwordService, files }, ok ? 200 : 503)
  })
  app.route('/v1/auth', authRoutes)
  app.route('/v1/staff', teamRoutes)
  app.route('/v1/patients', mergeRoutes) // before patientRoutes: '/duplicate-check' must not be read as an :id
  app.route('/v1/patients', patientRoutes)
  app.route('/v1/appointments', appointmentRoutes)
  app.route('/v1/public', publicRoutes) // before the '/v1' mounts below: their sign-in check must not run for these
  app.route('/v1/admin', adminRoutes)
  app.route('/v1', resourceRoutes)
  app.route('/v1', billingRoutes)
  app.route('/v1', clinicalRoutes)
  app.route('/v1', filesRoutes)
  app.route('/v1', prescriptionRoutes)
  app.route('/v1', whatsappRoutes)
  app.route('/v1', settingsRoutes)
  app.route('/v1', recordRoutes)
  app.route('/v1', practiceRoutes)
  app.route('/v1', visitRoutes)
  app.route('/v1', libraryRoutes)
  app.route('/v1', reportRoutes)
  app.notFound((c) => fail(c, new ApiError(404, 'not_found', 'Not found')))
  app.onError((e, c) => {
    // Internal details stay in platform logs, never in the response.
    console.error('unhandled', c.get('requestId'), e instanceof Error ? e.message : e)
    return fail(c, new ApiError(503, 'unavailable', 'Service unavailable'))
  })
  return app
}
