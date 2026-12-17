import { createReadStream, createWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { currentUser, requireAdmin } from '../../../auth/webapp-auth.js';
import type { AppContext } from '../../../context.js';
import { BACKUP_STATUSES, SERVICE_STATUSES } from '../../../database/schema.js';
import { AppError } from '../../../lib/errors.js';
import { resolveInside } from '../../../lib/filenames.js';
import { idParam, ok, pagination, parse } from '../../../lib/http.js';
import { newId } from '../../../lib/ids.js';
import { isValidRateLimit } from '../../../rate-limit/rate-limit.js';
import { defaultLimitsSchema } from '../../../services/settings.service.js';
import { selfBackupConfigSchema } from '../../../services/self-backup.service.js';

const rateLimitOverride = z
  .string()
  .trim()
  .max(32)
  .refine(isValidRateLimit, 'Invalid rate limit (e.g. "60/minute")')
  .nullable()
  .optional();

const userLimitsBody = z
  .object({
    maxServices: z.number().int().min(0).max(10_000).nullable().optional(),
    maxBackupSizeMb: z.number().int().min(1).max(4000).nullable().optional(),
    apiRateLimit: rateLimitOverride,
    backupRateLimit: rateLimitOverride,
  })
  .strict();

const serviceLimitsBody = z
  .object({
    maxBackupSizeMb: z.number().int().min(1).max(4000).nullable().optional(),
    apiRateLimit: rateLimitOverride,
    backupRateLimit: rateLimitOverride,
    heartbeatRateLimit: rateLimitOverride,
  })
  .strict();

/** All routes require an admin, determined server-side from the database / ADMIN_TELEGRAM_ID. */
export async function adminRoutes(app: FastifyInstance, { ctx }: { ctx: AppContext }) {
  for (const hook of requireAdmin(ctx)) app.addHook('preHandler', hook);

  app.get('/stats', async (_request, reply) =>
    ok(reply, { ...ctx.stats.system(), queue: ctx.backupQueue.size, uptimeSeconds: Math.round(process.uptime()) }),
  );

  // ---------------------------------------------------------------- Users

  app.get('/users', async (request, reply) => {
    const query = parse(
      pagination.extend({
        q: z.string().trim().max(100).optional(),
        blocked: z.enum(['true', 'false']).optional().transform((v) => (v === undefined ? undefined : v === 'true')),
      }),
      request.query,
    );
    const { items, total } = ctx.users.list(query);
    return ok(reply, {
      total,
      items: items.map(({ user, serviceCount }) => ({ ...user, isAdmin: ctx.users.isAdmin(user), isRootAdmin: ctx.users.isRootAdmin(user), serviceCount })),
    });
  });

  app.get('/users/:id', async (request, reply) => {
    const { id } = parse(idParam, request.params);
    const user = ctx.users.require(id);
    return ok(reply, {
      user: { ...user, isAdmin: ctx.users.isAdmin(user), isRootAdmin: ctx.users.isRootAdmin(user) },
      effectiveLimits: ctx.limits.forUser(user),
      services: ctx.services.listForUser(user.id),
      destinations: ctx.destinations.list(user.id),
      recentBackups: ctx.backups.list({ userId: user.id }, { limit: 20, offset: 0 }).items,
    });
  });

  app.post('/users/:id/block', async (request, reply) => {
    const { id } = parse(idParam, request.params);
    const { reason } = parse(z.object({ reason: z.string().trim().max(300).optional() }), request.body);
    const actor = currentUser(request);
    if (actor.id === id) throw new AppError('FORBIDDEN', 'You cannot block yourself');
    const target = ctx.users.require(id);
    if (ctx.users.isAdmin(target) && !ctx.users.isRootAdmin(actor)) {
      throw new AppError('FORBIDDEN', 'Only the root admin can block administrators');
    }
    const user = ctx.users.setBlocked(target, true, reason);
    ctx.audit.log({ actorUserId: actor.id, action: 'user.block', targetType: 'user', targetId: id, metadata: { reason }, ip: request.ip });
    return ok(reply, user);
  });

  app.post('/users/:id/unblock', async (request, reply) => {
    const { id } = parse(idParam, request.params);
    const user = ctx.users.setBlocked(ctx.users.require(id), false);
    ctx.audit.log({ actorUserId: currentUser(request).id, action: 'user.unblock', targetType: 'user', targetId: id, ip: request.ip });
    return ok(reply, user);
  });

  app.patch('/users/:id/limits', async (request, reply) => {
    const { id } = parse(idParam, request.params);
    const body = parse(userLimitsBody, request.body);
    ctx.users.require(id);
    const user = ctx.users.updateLimits(id, body);
    ctx.audit.log({ actorUserId: currentUser(request).id, action: 'user.limits', targetType: 'user', targetId: id, metadata: body, ip: request.ip });
    return ok(reply, { user, effectiveLimits: ctx.limits.forUser(user) });
  });

  /** Only the root admin (ADMIN_TELEGRAM_ID) may grant or revoke admin rights. */
  app.patch('/users/:id/role', async (request, reply) => {
    const actor = currentUser(request);
    if (!ctx.users.isRootAdmin(actor)) throw new AppError('FORBIDDEN', 'Only the root admin can change roles');
    const { id } = parse(idParam, request.params);
    const { role } = parse(z.object({ role: z.enum(['USER', 'ADMIN']) }), request.body);
    const user = ctx.users.setRole(ctx.users.require(id), role);
    ctx.audit.log({ actorUserId: actor.id, action: 'user.role', targetType: 'user', targetId: id, metadata: { role }, ip: request.ip });
    return ok(reply, user);
  });

  // ---------------------------------------------------------------- Services

  app.get('/services', async (request, reply) => {
    const query = parse(
      pagination.extend({
        q: z.string().trim().max(100).optional(),
        userId: z.string().max(64).optional(),
        status: z.enum(SERVICE_STATUSES).optional(),
      }),
      request.query,
    );
    return ok(reply, ctx.services.adminList(query));
  });

  /** Enable (ACTIVE) or suspend (SUSPENDED) a service. Users cannot lift a suspension. */
  app.patch('/services/:id/status', async (request, reply) => {
    const { id } = parse(idParam, request.params);
    const { status } = parse(z.object({ status: z.enum(['ACTIVE', 'SUSPENDED']) }), request.body);
    const service = ctx.services.adminSetStatus(id, status);
    ctx.audit.log({
      actorUserId: currentUser(request).id,
      action: status === 'SUSPENDED' ? 'service.suspend' : 'service.enable',
      targetType: 'service',
      targetId: id,
      ip: request.ip,
    });
    return ok(reply, ctx.services.view(service));
  });

  app.patch('/services/:id/limits', async (request, reply) => {
    const { id } = parse(idParam, request.params);
    const body = parse(serviceLimitsBody, request.body);
    const service = ctx.services.adminSetLimits(id, body);
    ctx.audit.log({ actorUserId: currentUser(request).id, action: 'service.limits', targetType: 'service', targetId: id, metadata: body, ip: request.ip });
    return ok(reply, ctx.services.view(service));
  });

  // ---------------------------------------------------------------- Backups / health

  app.get('/backups', async (request, reply) => {
    const query = parse(
      pagination.extend({
        userId: z.string().max(64).optional(),
        serviceId: z.string().max(64).optional(),
        status: z.enum(BACKUP_STATUSES).optional(),
      }),
      request.query,
    );
    return ok(reply, ctx.backups.list({ userId: query.userId }, query));
  });

  // ---------------------------------------------------------------- Settings

  app.get('/settings/limits', async (_request, reply) =>
    ok(reply, { limits: ctx.settings.getDefaultLimits(), envDefaults: ctx.settings.envDefaults() }),
  );

  app.put('/settings/limits', async (request, reply) => {
    const body = parse(defaultLimitsSchema.partial().strict(), request.body);
    const limits = ctx.settings.updateDefaultLimits(body);
    ctx.audit.log({ actorUserId: currentUser(request).id, action: 'settings.limits', metadata: body, ip: request.ip });
    return ok(reply, { limits, envDefaults: ctx.settings.envDefaults() });
  });

  app.delete('/settings/limits', async (request, reply) => {
    const limits = ctx.settings.resetDefaultLimits();
    ctx.audit.log({ actorUserId: currentUser(request).id, action: 'settings.limits.reset', ip: request.ip });
    return ok(reply, { limits, envDefaults: ctx.settings.envDefaults() });
  });

  // ---------------------------------------------------------------- GotYouBro's own database backup

  app.get('/self-backup', async (_request, reply) => ok(reply, ctx.selfBackup.status()));

  /** Save the schedule; the admin saving it receives the backups in their private chat. */
  app.put('/self-backup', async (request, reply) => {
    const body = parse(selfBackupConfigSchema.strict(), request.body);
    const actor = currentUser(request);
    const status = ctx.selfBackup.configure(actor, body);
    ctx.audit.log({ actorUserId: actor.id, action: 'self-backup.configure', metadata: body, ip: request.ip });
    return ok(reply, status);
  });

  app.post('/self-backup/run', async (request, reply) => {
    const actor = currentUser(request);
    ctx.audit.log({ actorUserId: actor.id, action: 'self-backup.run', ip: request.ip });
    const result = await ctx.selfBackup.run('manual');
    if (result.lastStatus === 'FAILED') throw new AppError('TELEGRAM_DELIVERY_FAILED', result.lastError ?? 'Database backup failed', { status: ctx.selfBackup.status() });
    return ok(reply, ctx.selfBackup.status());
  });

  /**
   * A two-minute link that downloads a fresh `.sqlite.gz` snapshot. A link (rather than this request
   * returning the file) lets Telegram's native downloader and plain browser links fetch it.
   */
  app.post('/self-backup/download-link', async (request, reply) => {
    const actor = currentUser(request);
    const { token, expiresAt } = ctx.selfBackup.createDownloadLink();
    ctx.audit.log({ actorUserId: actor.id, action: 'self-backup.download', ip: request.ip });
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
    return ok(reply, { url: `/api/v1/self-backup/download/${token}`, filename: `gotyoubro-${stamp}.sqlite.gz`, expiresAt });
  });

  /**
   * Replace ALL data with an uploaded database backup (`.sqlite.gz`, or the `.sqlite` inside it).
   * Requires `?confirm=true`. The previous data is kept as a pre-restore copy in the data folder.
   */
  app.post('/self-backup/restore', async (request, reply) => {
    parse(z.object({ confirm: z.literal('true', { error: 'Add ?confirm=true: a restore replaces all data' }) }), request.query);
    if (!request.isMultipart()) throw new AppError('UNSUPPORTED_MEDIA_TYPE', 'Upload the backup as multipart/form-data in a "file" field');
    const actor = currentUser(request);

    await fs.mkdir(ctx.config.tmpDir, { recursive: true });
    const upload = resolveInside(ctx.config.tmpDir, `restore-${newId(24)}.upload`);
    try {
      const part = await request.file();
      if (!part) throw new AppError('VALIDATION_ERROR', 'No file uploaded');
      await pipeline(part.file, createWriteStream(upload, { flags: 'wx', mode: 0o600 }));
      if (part.file.truncated) throw new AppError('FILE_TOO_LARGE', 'The backup file is too large to upload');
    } catch (err) {
      await fs.rm(upload, { force: true }).catch(() => undefined);
      if ((err as { code?: string }).code === 'FST_REQ_FILE_TOO_LARGE') throw new AppError('FILE_TOO_LARGE', 'The backup file is too large to upload');
      throw err;
    }

    const result = await ctx.databaseRestore.restore(upload); // deletes the upload
    // The restored data may not contain the admin who did this: then the entry has no actor id.
    ctx.audit.log({
      actorUserId: ctx.users.getById(actor.id) ? actor.id : null,
      action: 'self-backup.restore',
      metadata: { telegramId: actor.telegramId, safetyCopy: result.safetyCopy, rows: result.rows },
      ip: request.ip,
    });
    return ok(reply, result);
  });

  app.get('/audit-logs', async (request, reply) => {
    const query = parse(pagination, request.query);
    return ok(reply, ctx.audit.list(query.limit, query.offset));
  });
}

/**
 * GET /api/v1/self-backup/download/:token: streams a fresh snapshot for a link made by
 * POST /admin/self-backup/download-link. The unguessable, two-minute token is the authorisation,
 * so it works without an Authorization header (Telegram's downloader, a plain link).
 */
export async function selfBackupDownloadRoutes(app: FastifyInstance, { ctx }: { ctx: AppContext }) {
  app.get('/download/:token', async (request, reply) => {
    const { token } = parse(z.object({ token: z.string().regex(/^[\w-]{16,64}$/) }), request.params);
    if (!ctx.selfBackup.isValidDownloadToken(token)) throw new AppError('NOT_FOUND', 'This download link has expired: create a new one');
    if (ctx.databaseRestore.isRestoring) throw new AppError('CONFLICT', 'A restore is in progress: try again in a moment');

    const snapshot = await ctx.selfBackup.createSnapshot();
    reply.raw.once('close', () => void snapshot.cleanup());
    return reply
      .header('Content-Type', 'application/gzip')
      .header('Content-Length', snapshot.size)
      .header('Content-Disposition', `attachment; filename="${snapshot.filename}"`)
      .header('Cache-Control', 'no-store')
      // Telegram Web's downloadFile fetches the file from its own origin.
      .header('Access-Control-Allow-Origin', 'https://web.telegram.org')
      .header('Cross-Origin-Resource-Policy', 'cross-origin')
      .send(createReadStream(snapshot.path));
  });
}
