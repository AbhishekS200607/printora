import { randomUUID } from 'node:crypto';
import { env } from '../config/env.js';
import { getSupabaseAdmin, localStore } from '../config/supabase.js';
import { Errors } from '../utils/errors.js';
import { ttlCache } from '../utils/cache.js';

/**
 * Unified data access layer.
 * Uses Supabase PostgreSQL + RPCs in production, and localStore in LOCAL_DEV_MODE / test.
 */
export const repo = {
  // ---------- System Settings ----------
  async getSetting(key, { bypassCache = false } = {}) {
    const cacheKey = `setting:${key}`;
    if (!bypassCache && key !== 'maintenance_mode') {
      const cached = ttlCache.get(cacheKey);
      if (cached !== undefined) return cached;
    }
    if (!env.localDevMode) {
      const { data, error } = await getSupabaseAdmin()
        .from('system_settings')
        .select('*')
        .eq('key', key)
        .maybeSingle();
      if (error) throw error;
      const val = data?.value ?? null;
      if (!bypassCache && key !== 'maintenance_mode') ttlCache.set(cacheKey, val, 15000);
      return val;
    }
    return localStore.system_settings.get(key)?.value ?? null;
  },

  async setSetting(key, value, updatedBy = null) {
    ttlCache.del(`setting:${key}`);
    const now = new Date().toISOString();
    if (!env.localDevMode) {
      const { data, error } = await getSupabaseAdmin()
        .from('system_settings')
        .upsert({ key, value, updated_by: updatedBy, updated_at: now })
        .select()
        .single();
      if (error) throw error;
      return data;
    }
    const existing = localStore.system_settings.get(key) || { key, description: '' };
    const updated = { ...existing, value, updated_by: updatedBy, updated_at: now };
    localStore.system_settings.set(key, updated);
    return updated;
  },

  async getAllSettings() {
    if (!env.localDevMode) {
      const { data, error } = await getSupabaseAdmin().from('system_settings').select('*');
      if (error) throw error;
      return data;
    }
    return Array.from(localStore.system_settings.values());
  },

  // ---------- Rate Limiting (Atomic) ----------
  async consumeRateLimit(bucketKey, limit, windowSeconds) {
    if (!env.localDevMode) {
      const { data, error } = await getSupabaseAdmin().rpc('consume_rate_limit', {
        p_bucket_key: bucketKey,
        p_limit: limit,
        p_window_seconds: windowSeconds
      });
      if (error) throw error;
      const row = Array.isArray(data) ? data[0] : data;
      return {
        allowed: Boolean(row.allowed),
        remaining: Number(row.remaining),
        resetAt: new Date(row.reset_at)
      };
    }

    const nowMs = Date.now();
    const existing = localStore.rate_limit_buckets.get(bucketKey);
    let tokens = 1;
    let expiresAtMs = nowMs + windowSeconds * 1000;

    if (existing && existing.expiresAtMs > nowMs) {
      tokens = existing.tokens + 1;
      expiresAtMs = existing.expiresAtMs;
    }

    localStore.rate_limit_buckets.set(bucketKey, { tokens, expiresAtMs });
    return {
      allowed: tokens <= limit,
      remaining: Math.max(0, limit - tokens),
      resetAt: new Date(expiresAtMs)
    };
  },

  // ---------- Guest Sessions ----------
  async createGuestSession({ tokenHash, ipHash, userAgentHash, expiresAt }) {
    const id = randomUUID();
    const now = new Date().toISOString();
    const record = {
      id,
      token_hash: tokenHash,
      ip_hash: ipHash,
      user_agent_hash: userAgentHash,
      expires_at: expiresAt,
      revoked_at: null,
      created_at: now,
      last_seen_at: now
    };
    if (!env.localDevMode) {
      const { data, error } = await getSupabaseAdmin().from('guest_sessions').insert(record).select().single();
      if (error) throw error;
      return data;
    }
    localStore.guest_sessions.set(id, record);
    return record;
  },

  async findGuestSessionByTokenHash(tokenHash) {
    if (!env.localDevMode) {
      const { data, error } = await getSupabaseAdmin()
        .from('guest_sessions')
        .select('*')
        .eq('token_hash', tokenHash)
        .is('revoked_at', null)
        .gt('expires_at', new Date().toISOString())
        .maybeSingle();
      if (error) throw error;
      return data;
    }
    const now = Date.now();
    for (const session of localStore.guest_sessions.values()) {
      if (
        session.token_hash === tokenHash &&
        !session.revoked_at &&
        new Date(session.expires_at).getTime() > now
      ) {
        return session;
      }
    }
    return null;
  },

  async revokeGuestSession(id) {
    const now = new Date().toISOString();
    if (!env.localDevMode) {
      await getSupabaseAdmin().from('guest_sessions').update({ revoked_at: now }).eq('id', id);
      return;
    }
    const s = localStore.guest_sessions.get(id);
    if (s) s.revoked_at = now;
  },

  // ---------- Profiles & User Sessions ----------
  async findProfileById(id) {
    if (!env.localDevMode) {
      const { data, error } = await getSupabaseAdmin().from('profiles').select('*').eq('id', id).maybeSingle();
      if (error) throw error;
      return data;
    }
    return localStore.profiles.get(id) || null;
  },

  async findProfileByEmail(email) {
    const normalized = String(email).trim().toLowerCase();
    if (!env.localDevMode) {
      const { data, error } = await getSupabaseAdmin().from('profiles').select('*').eq('email', normalized).maybeSingle();
      if (error) throw error;
      return data;
    }
    for (const p of localStore.profiles.values()) {
      if (p.email.toLowerCase() === normalized) return p;
    }
    return null;
  },

  async createLocalProfile({ id, email, passwordHash, fullName, role = 'user' }) {
    const now = new Date().toISOString();
    const record = {
      id: id || randomUUID(),
      email: email.trim().toLowerCase(),
      password_hash: passwordHash,
      full_name: fullName || '',
      role,
      default_color_mode: 'bw',
      default_duplex: false,
      default_paper_size: 'A4',
      is_active: true,
      created_at: now,
      updated_at: now
    };
    localStore.profiles.set(record.id, record);
    return record;
  },

  async updateProfile(id, updates) {
    const allowed = {};
    for (const k of ['full_name', 'default_color_mode', 'default_duplex', 'default_paper_size']) {
      if (updates[k] !== undefined) allowed[k] = updates[k];
    }
    allowed.updated_at = new Date().toISOString();

    if (!env.localDevMode) {
      const { data, error } = await getSupabaseAdmin().from('profiles').update(allowed).eq('id', id).select().single();
      if (error) throw error;
      return data;
    }
    const p = localStore.profiles.get(id);
    if (!p) throw Errors.notFound('Profile');
    Object.assign(p, allowed);
    return p;
  },

  // ---------- Printers & Capabilities ----------
  async listPrinters({ includeDisabled = false } = {}) {
    if (!env.localDevMode) {
      let query = getSupabaseAdmin()
        .from('printers')
        .select('id, station_code, name, location, driver_type, status, status_message, paper_level, toner_level, pages_per_minute, active_lease_job_id, last_heartbeat_at, is_enabled, created_at, updated_at, printer_capabilities(*)');
      if (!includeDisabled) query = query.eq('is_enabled', true);
      const { data, error } = await query.order('station_code');
      if (error) throw error;
      return data.map((p) => ({
        ...p,
        capabilities: Array.isArray(p.printer_capabilities) ? p.printer_capabilities[0] : p.printer_capabilities
      }));
    }
    return Array.from(localStore.printers.values())
      .filter((p) => includeDisabled || p.is_enabled)
      .map((p) => {
        const { agent_token_hash, ...safePrinter } = p;
        return {
          ...safePrinter,
          capabilities: localStore.printer_capabilities.get(p.id) || null
        };
      })
      .sort((a, b) => a.station_code.localeCompare(b.station_code));
  },

  async getPrinterByIdOrCode(idOrCode) {
    if (!env.localDevMode) {
      const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(idOrCode);
      const col = isUuid ? 'id' : 'station_code';
      const { data, error } = await getSupabaseAdmin()
        .from('printers')
        .select('*, printer_capabilities(*)')
        .eq(col, idOrCode)
        .maybeSingle();
      if (error) throw error;
      if (!data) return null;
      return {
        ...data,
        capabilities: Array.isArray(data.printer_capabilities) ? data.printer_capabilities[0] : data.printer_capabilities
      };
    }
    for (const p of localStore.printers.values()) {
      if (p.id === idOrCode || p.station_code.toUpperCase() === String(idOrCode).toUpperCase()) {
        const { agent_token_hash, ...safePrinter } = p;
        return {
          ...safePrinter,
          capabilities: localStore.printer_capabilities.get(p.id) || null
        };
      }
    }
    return null;
  },

  async getPrinterWithSecretById(id) {
    if (!env.localDevMode) {
      const { data, error } = await getSupabaseAdmin().from('printers').select('*').eq('id', id).maybeSingle();
      if (error) throw error;
      return data;
    }
    return localStore.printers.get(id) || null;
  },

  async updatePrinter(id, updates) {
    const now = new Date().toISOString();
    if (!env.localDevMode) {
      const { data, error } = await getSupabaseAdmin()
        .from('printers')
        .update({ ...updates, updated_at: now })
        .eq('id', id)
        .select()
        .single();
      if (error) throw error;
      return data;
    }
    const p = localStore.printers.get(id);
    if (!p) throw Errors.notFound('Printer');
    Object.assign(p, updates, { updated_at: now });
    const { agent_token_hash, ...safe } = p;
    return safe;
  },

  async updatePrinterCapabilities(printerId, caps) {
    const now = new Date().toISOString();
    const allowed = {
      supports_color: Boolean(caps.supports_color),
      supports_bw: caps.supports_bw !== false,
      supports_duplex: Boolean(caps.supports_duplex),
      supported_paper_sizes: Array.isArray(caps.supported_paper_sizes) && caps.supported_paper_sizes.length
        ? caps.supported_paper_sizes
        : ['A4'],
      updated_at: now
    };
    if (!env.localDevMode) {
      const { data, error } = await getSupabaseAdmin()
        .from('printer_capabilities')
        .upsert({ printer_id: printerId, ...allowed }, { onConflict: 'printer_id' })
        .select()
        .single();
      if (error) throw error;
      return data;
    }
    const existing = localStore.printer_capabilities.get(printerId) || { printer_id: printerId, max_copies: 50, max_pages_per_job: 200 };
    const updated = { ...existing, ...allowed };
    localStore.printer_capabilities.set(printerId, updated);
    return updated;
  },

  // ---------- Pricing Rules ----------
  async listPricingRules() {
    const cached = ttlCache.get('pricing_rules');
    if (cached !== undefined) return cached;
    if (!env.localDevMode) {
      const { data, error } = await getSupabaseAdmin().from('pricing_rules').select('*').order('paper_size');
      if (error) throw error;
      ttlCache.set('pricing_rules', data, 15000);
      return data;
    }
    return [...localStore.pricing_rules];
  },

  async upsertPricingRule({ paper_size, color_mode, duplex, price_per_page_paise, duplex_discount_paise = 0, is_active = true, updated_by = null }) {
    ttlCache.del('pricing_rules');
    const now = new Date().toISOString();
    if (!env.localDevMode) {
      const { data, error } = await getSupabaseAdmin()
        .from('pricing_rules')
        .upsert({ paper_size, color_mode, duplex, price_per_page_paise, duplex_discount_paise, is_active, updated_by, updated_at: now }, { onConflict: 'paper_size,color_mode,duplex' })
        .select()
        .single();
      if (error) throw error;
      return data;
    }
    const existing = localStore.pricing_rules.find(
      (r) => r.paper_size === paper_size && r.color_mode === color_mode && r.duplex === Boolean(duplex)
    );
    if (existing) {
      Object.assign(existing, { price_per_page_paise, duplex_discount_paise, is_active, updated_by, updated_at: now });
      return existing;
    }
    const created = { id: randomUUID(), paper_size, color_mode, duplex: Boolean(duplex), price_per_page_paise, duplex_discount_paise, is_active, updated_by, updated_at: now };
    localStore.pricing_rules.push(created);
    return created;
  },

  // ---------- Print Files ----------
  async createPrintFile(fileRecord) {
    const record = { id: randomUUID(), created_at: new Date().toISOString(), status: 'STORED', deleted_at: null, ...fileRecord };
    if (!env.localDevMode) {
      const { data, error } = await getSupabaseAdmin().from('print_files').insert(record).select().single();
      if (error) throw error;
      return data;
    }
    localStore.print_files.set(record.id, record);
    return record;
  },

  async getPrintFileById(id) {
    if (!env.localDevMode) {
      const { data, error } = await getSupabaseAdmin().from('print_files').select('*').eq('id', id).maybeSingle();
      if (error) throw error;
      return data;
    }
    return localStore.print_files.get(id) || null;
  },

  async getPrintFileByShareCode(shareCode) {
    const code = String(shareCode || '').trim();
    if (!code) return null;
    if (!env.localDevMode) {
      const { data, error } = await getSupabaseAdmin()
        .from('print_files')
        .select('*')
        .eq('share_code', code)
        .maybeSingle();
      if (error) throw error;
      return data;
    }
    for (const f of localStore.print_files.values()) {
      if (f.share_code === code) return f;
    }
    return null;
  },

  async shouldKeepSharedFile(file) {
    if (!file || !file.share_code) return false;
    const nowMs = Date.now();
    const unrevokedAndValid = !file.share_revoked_at && file.share_expires_at && new Date(file.share_expires_at).getTime() > nowMs;
    if (unrevokedAndValid) return true;

    const ACTIVE_SHARED = ['VALIDATED', 'AWAITING_PAYMENT', 'HELD', 'QUEUED', 'ASSIGNED', 'PRINTING'];
    if (!env.localDevMode) {
      const { data } = await getSupabaseAdmin()
        .from('print_jobs')
        .select('id')
        .or(`shared_from_file_id.eq.${file.id},share_code.eq.${file.share_code}`)
        .in('status', ACTIVE_SHARED)
        .limit(1);
      return (data || []).length > 0;
    }
    for (const j of localStore.print_jobs.values()) {
      if ((j.shared_from_file_id === file.id || j.share_code === file.share_code) && ACTIVE_SHARED.includes(j.status)) {
        return true;
      }
    }
    return false;
  },

  async listJobsByShareCode(shareCode, fileId = null) {
    const code = String(shareCode || '').trim();
    if (!code && !fileId) return [];
    const VISIBLE = ['HELD', 'QUEUED', 'ASSIGNED', 'PRINTING', 'COMPLETED', 'FAILED', 'REVIEW_REQUIRED'];
    if (!env.localDevMode) {
      let q = getSupabaseAdmin()
        .from('print_jobs')
        .select('id, order_code, printer_id, user_id, payer_label, buyer_label, copies, color_mode, status, failure_reason, release_pin, selected_pages_count, pages_printed, created_at')
        .in('status', VISIBLE)
        .order('created_at', { ascending: false })
        .limit(100);
      if (fileId && code) q = q.or(`shared_from_file_id.eq.${fileId},share_code.eq.${code}`);
      else if (fileId) q = q.eq('shared_from_file_id', fileId);
      else q = q.eq('share_code', code);

      const { data: jobs, error } = await q;
      if (error) throw error;
      const jobIds = (jobs || []).map((j) => j.id);
      const userIds = Array.from(new Set((jobs || []).map((j) => j.user_id).filter(Boolean)));
      const printerIds = Array.from(new Set((jobs || []).map((j) => j.printer_id).filter(Boolean)));
      const payByJob = new Map();
      const nameByUser = new Map();
      const codeByPrinter = new Map();
      if (printerIds.length > 0) {
        const { data: prs } = await getSupabaseAdmin()
          .from('printers')
          .select('id, station_code')
          .in('id', printerIds);
        for (const pr of prs || []) codeByPrinter.set(pr.id, pr.station_code || null);
      }
      if (jobIds.length > 0) {
        const { data: pays } = await getSupabaseAdmin()
          .from('payments')
          .select('job_id, confirmed_at')
          .in('job_id', jobIds)
          .eq('status', 'SUCCEEDED');
        for (const p of pays || []) payByJob.set(p.job_id, p.confirmed_at || null);
      }
      if (userIds.length > 0) {
        const { data: profs } = await getSupabaseAdmin()
          .from('profiles')
          .select('id, full_name')
          .in('id', userIds);
        for (const pr of profs || []) nameByUser.set(pr.id, pr.full_name || 'Student');
      }
      return (jobs || []).map((j) => ({
        orderCode: j.order_code,
        stationCode: (j.printer_id && codeByPrinter.get(j.printer_id)) || null,
        displayName: (j.user_id && nameByUser.get(j.user_id)) || j.payer_label || j.buyer_label || 'Guest',
        copies: j.copies,
        colorMode: j.color_mode,
        status: j.status,
        selectedPagesCount: j.selected_pages_count || 0,
        pagesPrinted: j.pages_printed || 0,
        failureReason: j.failure_reason || null,
        releasePin: j.status === 'HELD' ? (j.release_pin || null) : null,
        paidAt: payByJob.get(j.id) || j.created_at,
        createdAt: j.created_at
      }));
    }
    const jobs = Array.from(localStore.print_jobs.values())
      .filter((j) => VISIBLE.includes(j.status) && ((fileId && j.shared_from_file_id === fileId) || (code && j.share_code === code)))
      .sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
    return jobs.map((j) => {
      const prof = j.user_id ? localStore.profiles.get(j.user_id) : null;
      const printer = j.printer_id ? localStore.printers.get(j.printer_id) : null;
      const pay = Array.from(localStore.payments.values()).find((p) => p.job_id === j.id && p.status === 'SUCCEEDED');
      return {
        orderCode: j.order_code,
        stationCode: printer?.station_code || null,
        displayName: prof?.full_name || j.payer_label || j.buyer_label || 'Guest',
        copies: j.copies,
        colorMode: j.color_mode,
        status: j.status,
        selectedPagesCount: j.selected_pages_count || 0,
        pagesPrinted: j.pages_printed || 0,
        failureReason: j.failure_reason || null,
        releasePin: j.status === 'HELD' ? (j.release_pin || null) : null,
        paidAt: pay?.confirmed_at || j.created_at,
        createdAt: j.created_at
      };
    });
  },

  async findHeldJobByOtp(printerId, otp) {
    const cleanOtp = String(otp || '').trim();
    if (!cleanOtp) return null;
    if (!env.localDevMode) {
      const { data, error } = await getSupabaseAdmin()
        .from('print_jobs')
        .select('*')
        .eq('printer_id', printerId)
        .eq('status', 'HELD')
        .eq('release_pin', cleanOtp)
        .is('released_at', null)
        .maybeSingle();
      if (error) throw error;
      return data;
    }
    for (const j of localStore.print_jobs.values()) {
      if (j.printer_id === printerId && j.status === 'HELD' && j.release_pin === cleanOtp && !j.released_at) {
        return j;
      }
    }
    return null;
  },

  async listExpiredHeldJobs(nowIso) {
    if (!env.localDevMode) {
      const { data, error } = await getSupabaseAdmin()
        .from('print_jobs')
        .select('*')
        .eq('status', 'HELD')
        .lt('held_expires_at', nowIso)
        .limit(200);
      if (error) throw error;
      return data || [];
    }
    const nowMs = new Date(nowIso).getTime();
    return Array.from(localStore.print_jobs.values()).filter(
      (j) => j.status === 'HELD' && j.held_expires_at && new Date(j.held_expires_at).getTime() < nowMs
    );
  },

  async getPrintFileByJobId(jobId) {
    if (!env.localDevMode) {
      const { data, error } = await getSupabaseAdmin().from('print_files').select('*').eq('job_id', jobId).maybeSingle();
      if (error) throw error;
      if (data) return data;
    } else {
      for (const f of localStore.print_files.values()) {
        if (f.job_id === jobId) return f;
      }
    }
    const job = await this.getPrintJobById(jobId);
    if (job?.share_code) {
      return this.getPrintFileByShareCode(job.share_code);
    }
    if (job?.file_id) {
      return this.getPrintFileById(job.file_id);
    }
    return null;
  },

  async updatePrintFile(id, updates) {
    if (!env.localDevMode) {
      const { data, error } = await getSupabaseAdmin().from('print_files').update(updates).eq('id', id).select().single();
      if (error) throw error;
      return data;
    }
    const f = localStore.print_files.get(id);
    if (!f) return null;
    Object.assign(f, updates);
    return f;
  },

  async listExpiredPrintFiles(nowIso) {
    const PROTECTED_STATUSES = new Set(['HELD', 'QUEUED', 'ASSIGNED', 'PRINTING', 'REVIEW_REQUIRED']);
    const TERMINAL_STATUSES = new Set(['COMPLETED', 'CANCELLED', 'FAILED', 'EXPIRED']);

    if (!env.localDevMode) {
      const { data: files, error } = await getSupabaseAdmin()
        .from('print_files')
        .select('*')
        .eq('status', 'STORED')
        .lt('delete_after', nowIso);
      if (error) throw error;
      if (!files || files.length === 0) return [];

      const fileIds = files.map((f) => f.id);
      const { data: jobs, error: jobsErr } = await getSupabaseAdmin()
        .from('print_jobs')
        .select('id, file_id, shared_from_file_id, status')
        .or(`file_id.in.(${fileIds.join(',')}),shared_from_file_id.in.(${fileIds.join(',')})`);
      if (jobsErr) throw jobsErr;

      const protectedFileIds = new Set();
      const nonTerminalJobIds = [];
      const jobToFile = new Map();
      for (const j of jobs || []) {
        for (const fid of [j.file_id, j.shared_from_file_id].filter(Boolean)) {
          if (PROTECTED_STATUSES.has(j.status)) {
            protectedFileIds.add(fid);
          } else if (!TERMINAL_STATUSES.has(j.status)) {
            nonTerminalJobIds.push(j.id);
            jobToFile.set(j.id, fid);
          }
        }
      }

      if (nonTerminalJobIds.length > 0) {
        const { data: paid, error: payErr } = await getSupabaseAdmin()
          .from('payments')
          .select('job_id')
          .in('job_id', nonTerminalJobIds)
          .eq('status', 'SUCCEEDED');
        if (payErr) throw payErr;
        for (const p of paid || []) {
          const fid = jobToFile.get(p.job_id);
          if (fid) protectedFileIds.add(fid);
        }
      }

      const result = [];
      for (const f of files) {
        if (protectedFileIds.has(f.id)) continue;
        if (await this.shouldKeepSharedFile(f)) continue;
        result.push(f);
      }
      return result;
    }

    const nowMs = new Date(nowIso).getTime();
    const jobsByFile = new Map();
    for (const j of localStore.print_jobs.values()) {
      for (const fid of [j.file_id, j.shared_from_file_id].filter(Boolean)) {
        if (!jobsByFile.has(fid)) jobsByFile.set(fid, []);
        jobsByFile.get(fid).push(j);
      }
    }
    const succeededJobIds = new Set(
      Array.from(localStore.payments.values())
        .filter((p) => p.status === 'SUCCEEDED')
        .map((p) => p.job_id)
    );

    const out = [];
    for (const f of localStore.print_files.values()) {
      if (f.status !== 'STORED' || new Date(f.delete_after).getTime() >= nowMs) continue;
      const linkedJobs = jobsByFile.get(f.id) || [];
      const blockedByJob = linkedJobs.some(
        (j) => PROTECTED_STATUSES.has(j.status) || (succeededJobIds.has(j.id) && !TERMINAL_STATUSES.has(j.status))
      );
      if (blockedByJob) continue;
      if (await this.shouldKeepSharedFile(f)) continue;
      out.push(f);
    }
    return out;
  },

  // ---------- Print Jobs ----------
  async createPrintJob(jobRecord) {
    const now = new Date().toISOString();
    const record = {
      id: randomUUID(),
      pages_printed: 0,
      queue_position: null,
      estimated_wait_seconds: 0,
      failure_reason: null,
      lease_token: null,
      queued_at: null,
      started_at: null,
      completed_at: null,
      created_at: now,
      updated_at: now,
      ...jobRecord
    };
    if (!env.localDevMode) {
      const { data, error } = await getSupabaseAdmin().from('print_jobs').insert(record).select().single();
      if (error) {
        const isMissingCol = error.code === 'PGRST204' || error.code === '42703' || /column .* does not exist|schema cache/i.test(error.message || '');
        if (!isMissingCol) throw error;
        const fallback = { ...record };
        for (const col of [
          'pages_per_sheet', 'orientation', 'fit_to_page', 'rotation_deg',
          'clean_scan', 'corner_stamp', 'bulk_discount_paise', 'color_pages_count', 'bw_pages_count'
        ]) {
          delete fallback[col];
        }
        const retry = await getSupabaseAdmin().from('print_jobs').insert(fallback).select().single();
        if (retry.error) throw retry.error;
        return retry.data;
      }
      return data;
    }
    if (record.idempotency_key) {
      for (const existing of localStore.print_jobs.values()) {
        if (existing.idempotency_key === record.idempotency_key) {
          return existing;
        }
      }
    }
    localStore.print_jobs.set(record.id, record);
    return record;
  },

  async getPrintJobById(id) {
    if (!env.localDevMode) {
      const { data, error } = await getSupabaseAdmin().from('print_jobs').select('*').eq('id', id).maybeSingle();
      if (error) throw error;
      return data;
    }
    return localStore.print_jobs.get(id) || null;
  },

  async getPrintJobByIdempotencyKey(key) {
    if (!key) return null;
    if (!env.localDevMode) {
      const { data, error } = await getSupabaseAdmin().from('print_jobs').select('*').eq('idempotency_key', key).maybeSingle();
      if (error) throw error;
      return data;
    }
    for (const j of localStore.print_jobs.values()) {
      if (j.idempotency_key === key) return j;
    }
    return null;
  },

  async listExpiredPendingJobs(nowIso) {
    const PENDING_STATUSES = ['DRAFT', 'VALIDATED', 'AWAITING_PAYMENT'];
    if (!env.localDevMode) {
      const results = [];
      const pageSize = 500;
      let offset = 0;
      while (true) {
        const { data, error } = await getSupabaseAdmin()
          .from('print_jobs')
          .select('*')
          .in('status', PENDING_STATUSES)
          .lt('expires_at', nowIso)
          .order('expires_at', { ascending: true })
          .range(offset, offset + pageSize - 1);
        if (error) throw error;
        if (!data || data.length === 0) break;
        results.push(...data);
        if (data.length < pageSize) break;
        offset += pageSize;
      }
      return results;
    }
    const nowMs = new Date(nowIso).getTime();
    return Array.from(localStore.print_jobs.values()).filter(
      (j) => PENDING_STATUSES.includes(j.status) && j.expires_at && new Date(j.expires_at).getTime() < nowMs
    );
  },

  async updatePrintJob(id, updates) {
    const now = new Date().toISOString();
    if (!env.localDevMode) {
      const { data, error } = await getSupabaseAdmin()
        .from('print_jobs')
        .update({ ...updates, updated_at: now })
        .eq('id', id)
        .select()
        .single();
      if (error) throw error;
      return data;
    }
    const j = localStore.print_jobs.get(id);
    if (!j) throw Errors.notFound('Print job');
    Object.assign(j, updates, { updated_at: now });
    return j;
  },

  async listPrintJobs(filters = {}) {
    if (!env.localDevMode) {
      let q = getSupabaseAdmin().from('print_jobs').select('*');
      if (filters.userId) q = q.eq('user_id', filters.userId);
      if (filters.guestSessionId) q = q.eq('guest_session_id', filters.guestSessionId);
      if (filters.printerId) q = q.eq('printer_id', filters.printerId);
      if (filters.status) q = q.eq('status', filters.status);
      const { data, error } = await q.order('created_at', { ascending: false }).limit(filters.limit || 100);
      if (error) throw error;
      return data;
    }
    let items = Array.from(localStore.print_jobs.values());
    if (filters.userId) items = items.filter((j) => j.user_id === filters.userId);
    if (filters.guestSessionId) items = items.filter((j) => j.guest_session_id === filters.guestSessionId);
    if (filters.printerId) items = items.filter((j) => j.printer_id === filters.printerId);
    if (filters.status) items = items.filter((j) => j.status === filters.status);
    items.sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
    return items.slice(0, filters.limit || 100);
  },

  async getQueuedJobsForPrinter(printerId) {
    if (!env.localDevMode) {
      const { data, error } = await getSupabaseAdmin()
        .from('print_jobs')
        .select('*')
        .eq('printer_id', printerId)
        .in('status', ['QUEUED', 'ASSIGNED', 'PRINTING'])
        .order('queued_at', { ascending: true });
      if (error) throw error;
      return data;
    }
    return Array.from(localStore.print_jobs.values())
      .filter((j) => j.printer_id === printerId && ['QUEUED', 'ASSIGNED', 'PRINTING'].includes(j.status))
      .sort((a, b) => new Date(a.queued_at || a.created_at) - new Date(b.queued_at || b.created_at));
  },

  async getAllQueueCountsByPrinter() {
    const counts = new Map();
    if (!env.localDevMode) {
      const { data, error } = await getSupabaseAdmin()
        .from('print_jobs')
        .select('printer_id')
        .in('status', ['QUEUED', 'ASSIGNED', 'PRINTING']);
      if (error) throw error;
      for (const row of data || []) {
        counts.set(row.printer_id, (counts.get(row.printer_id) || 0) + 1);
      }
      return counts;
    }
    for (const j of localStore.print_jobs.values()) {
      if (['QUEUED', 'ASSIGNED', 'PRINTING'].includes(j.status)) {
        counts.set(j.printer_id, (counts.get(j.printer_id) || 0) + 1);
      }
    }
    return counts;
  },

  async getReservedSheetsMap() {
    const reserved = new Map();
    const ACTIVE = ['HELD', 'QUEUED', 'ASSIGNED', 'PRINTING'];
    if (!env.localDevMode) {
      const { data, error } = await getSupabaseAdmin()
        .from('print_jobs')
        .select('printer_id, sheets_needed, selected_pages_count, copies, pages_per_sheet, duplex')
        .in('status', ACTIVE);
      if (error) throw error;
      for (const row of data || []) {
        const s = Number(row.sheets_needed || 0) || (
          (row.duplex ? Math.ceil(Math.ceil((row.selected_pages_count || 1) / (row.pages_per_sheet || 1)) / 2) : Math.ceil((row.selected_pages_count || 1) / (row.pages_per_sheet || 1))) * (row.copies || 1)
        );
        reserved.set(row.printer_id, (reserved.get(row.printer_id) || 0) + s);
      }
      return reserved;
    }
    for (const j of localStore.print_jobs.values()) {
      if (ACTIVE.includes(j.status)) {
        const s = Number(j.sheets_needed || 0) || (
          (j.duplex ? Math.ceil(Math.ceil((j.selected_pages_count || 1) / (j.pages_per_sheet || 1)) / 2) : Math.ceil((j.selected_pages_count || 1) / (j.pages_per_sheet || 1))) * (j.copies || 1)
        );
        reserved.set(j.printer_id, (reserved.get(j.printer_id) || 0) + s);
      }
    }
    return reserved;
  },

  async getReservedSheetsForPrinter(printerId) {
    const map = await this.getReservedSheetsMap();
    return map.get(printerId) || 0;
  },

  async decrementPrinterPaperSheets(printerId, sheetsUsed) {
    const used = Math.max(0, Math.round(Number(sheetsUsed || 0)));
    if (used === 0) return null;
    const printer = await this.getPrinterByIdOrCode(printerId);
    if (!printer) return null;
    const capacity = Math.max(1, Number(printer.paper_capacity_sheets ?? 500));
    const currentSheets = Number(printer.paper_sheets ?? Math.round((Number(printer.paper_level ?? 100) / 100) * capacity));
    const nextSheets = Math.max(0, currentSheets - used);
    const nextLevel = Math.min(100, Math.max(0, Math.round((nextSheets / capacity) * 100)));
    return this.updatePrinter(printer.id, {
      paper_sheets: nextSheets,
      paper_level: nextLevel
    });
  },

  async claimNextPrintJob(printerId, leaseToken, leaseSeconds = 60) {
    if (!env.localDevMode) {
      const { data, error } = await getSupabaseAdmin().rpc('claim_next_print_job', {
        p_printer_id: printerId,
        p_lease_token: leaseToken,
        p_lease_seconds: leaseSeconds
      });
      if (error) throw error;
      return Array.isArray(data) && data.length > 0 ? data[0] : null;
    }

    const printer = localStore.printers.get(printerId);
    if (!printer || !printer.is_enabled) return null;
    if (['error', 'maintenance', 'offline'].includes(printer.status)) return null;
    if (printer.active_lease_job_id && printer.lease_expires_at && new Date(printer.lease_expires_at).getTime() > Date.now()) {
      return null;
    }

    // Block queue if any job is already ASSIGNED, PRINTING, FAILED, or REVIEW_REQUIRED on this printer
    const hasActiveOrBlocked = Array.from(localStore.print_jobs.values()).some(
      (j) => j.printer_id === printerId && ['ASSIGNED', 'PRINTING', 'FAILED', 'REVIEW_REQUIRED'].includes(j.status)
    );
    if (hasActiveOrBlocked) return null;

    const queued = Array.from(localStore.print_jobs.values())
      .filter((j) => j.printer_id === printerId && j.status === 'QUEUED')
      .sort((a, b) => new Date(a.queued_at || a.created_at) - new Date(b.queued_at || b.created_at));

    if (queued.length === 0) return null;
    const job = queued[0];
    const now = new Date().toISOString();

    job.status = 'ASSIGNED';
    job.lease_token = leaseToken;
    job.updated_at = now;

    printer.active_lease_job_id = job.id;
    printer.lease_expires_at = new Date(Date.now() + leaseSeconds * 1000).toISOString();
    printer.status = 'busy';
    printer.updated_at = now;

    await this.addJobEvent({
      job_id: job.id,
      from_status: 'QUEUED',
      to_status: 'ASSIGNED',
      actor_type: 'printer_agent',
      actor_id: printerId,
      message: 'Job claimed atomically by printer agent'
    });

    return job;
  },

  async addJobEvent(event) {
    const record = { id: randomUUID(), metadata: {}, created_at: new Date().toISOString(), ...event };
    if (!env.localDevMode) {
      const { error } = await getSupabaseAdmin().from('print_job_events').insert(record);
      if (error) throw error;
      return record;
    }
    localStore.print_job_events.push(record);
    return record;
  },

  async listJobEvents(jobId) {
    if (!env.localDevMode) {
      const { data, error } = await getSupabaseAdmin()
        .from('print_job_events')
        .select('*')
        .eq('job_id', jobId)
        .order('created_at', { ascending: true });
      if (error) throw error;
      return data;
    }
    return localStore.print_job_events.filter((e) => e.job_id === jobId);
  },

  // ---------- Payments & Receipts ----------
  async createPayment(paymentRecord) {
    const now = new Date().toISOString();
    const record = {
      id: randomUUID(),
      provider_reference: null,
      confirmed_at: null,
      failure_reason: null,
      created_at: now,
      updated_at: now,
      ...paymentRecord
    };
    if (!env.localDevMode) {
      const { data, error } = await getSupabaseAdmin().from('payments').insert(record).select().single();
      if (error) throw error;
      return data;
    }
    localStore.payments.set(record.id, record);
    return record;
  },

  async getPaymentById(paymentId) {
    if (!env.localDevMode) {
      const { data, error } = await getSupabaseAdmin()
        .from('payments')
        .select('*')
        .eq('id', paymentId)
        .maybeSingle();
      if (error) throw error;
      return data;
    }
    return localStore.payments.get(paymentId) || null;
  },

  async getPaymentBySessionId(paymentSessionId) {
    if (!env.localDevMode) {
      const { data, error } = await getSupabaseAdmin()
        .from('payments')
        .select('*')
        .eq('payment_session_id', paymentSessionId)
        .maybeSingle();
      if (error) throw error;
      return data;
    }
    for (const p of localStore.payments.values()) {
      if (p.payment_session_id === paymentSessionId) return p;
    }
    return null;
  },

  async getPaymentWithJobBySessionId(paymentSessionId) {
    if (!env.localDevMode) {
      const { data, error } = await getSupabaseAdmin()
        .from('payments')
        .select('*, print_jobs(*)')
        .eq('payment_session_id', paymentSessionId)
        .maybeSingle();
      if (error) throw error;
      if (!data) return null;
      const { print_jobs, ...payment } = data;
      const job = Array.isArray(print_jobs) ? print_jobs[0] : print_jobs;
      return { payment, job };
    }
    const payment = await this.getPaymentBySessionId(paymentSessionId);
    if (!payment) return null;
    const job = await this.getPrintJobById(payment.job_id);
    return { payment, job };
  },

  async getPaymentByJobId(jobId) {
    if (!env.localDevMode) {
      const { data, error } = await getSupabaseAdmin()
        .from('payments')
        .select('*')
        .eq('job_id', jobId)
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();
      if (error) throw error;
      return data;
    }
    const matches = Array.from(localStore.payments.values())
      .filter((p) => p.job_id === jobId)
      .sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
    return matches[0] || null;
  },

  async updatePayment(id, updates) {
    const now = new Date().toISOString();
    if (!env.localDevMode) {
      const { data, error } = await getSupabaseAdmin()
        .from('payments')
        .update({ ...updates, updated_at: now })
        .eq('id', id)
        .select()
        .single();
      if (error) throw error;
      return data;
    }
    const p = localStore.payments.get(id);
    if (!p) throw Errors.notFound('Payment');
    Object.assign(p, updates, { updated_at: now });
    return p;
  },

  async listPayments(limit = 100) {
    if (!env.localDevMode) {
      const { data, error } = await getSupabaseAdmin()
        .from('payments')
        .select('*, print_jobs(order_code)')
        .order('created_at', { ascending: false })
        .limit(limit);
      if (error) throw error;
      return (data || []).map((row) => {
        const { print_jobs, ...p } = row;
        const job = Array.isArray(print_jobs) ? print_jobs[0] : print_jobs;
        return { ...p, order_code: job?.order_code || '' };
      });
    }
    return Array.from(localStore.payments.values())
      .sort((a, b) => new Date(b.created_at) - new Date(a.created_at))
      .slice(0, limit)
      .map((p) => ({
        ...p,
        order_code: localStore.print_jobs.get(p.job_id)?.order_code || ''
      }));
  },

  async recordPaymentEventIdempotent({ payment_id, event_id, event_type, amount_paise, status, payload }) {
    if (!env.localDevMode) {
      const { data: existing } = await getSupabaseAdmin()
        .from('payment_events')
        .select('*')
        .eq('event_id', event_id)
        .maybeSingle();
      if (existing) return { duplicate: true, event: existing };

      const { data, error } = await getSupabaseAdmin()
        .from('payment_events')
        .insert({ payment_id, event_id, event_type, amount_paise, status, payload })
        .select()
        .single();
      if (error) {
        if (error.code === '23505') return { duplicate: true, event: null };
        throw error;
      }
      return { duplicate: false, event: data };
    }

    if (localStore.payment_events.has(event_id)) {
      return { duplicate: true, event: localStore.payment_events.get(event_id) };
    }
    const record = {
      id: randomUUID(),
      payment_id,
      event_id,
      event_type,
      amount_paise,
      status,
      payload: payload || {},
      processed_at: new Date().toISOString()
    };
    localStore.payment_events.set(event_id, record);
    return { duplicate: false, event: record };
  },

  async createReceipt(receiptRecord) {
    const record = { id: randomUUID(), issued_at: new Date().toISOString(), ...receiptRecord };
    if (!env.localDevMode) {
      const { data, error } = await getSupabaseAdmin().from('receipts').insert(record).select().single();
      if (error) throw error;
      return data;
    }
    for (const r of localStore.receipts.values()) {
      if (r.job_id === record.job_id) return r;
    }
    localStore.receipts.set(record.id, record);
    return record;
  },

  async getReceiptByJobId(jobId) {
    if (!env.localDevMode) {
      const { data, error } = await getSupabaseAdmin().from('receipts').select('*').eq('job_id', jobId).maybeSingle();
      if (error) throw error;
      return data;
    }
    for (const r of localStore.receipts.values()) {
      if (r.job_id === jobId) return r;
    }
    return null;
  },

  // ---------- Notifications & Audit Logs ----------
  async createNotification(notif) {
    const record = { id: randomUUID(), is_read: false, created_at: new Date().toISOString(), ...notif };
    if (!env.localDevMode) {
      const { data, error } = await getSupabaseAdmin().from('notifications').insert(record).select().single();
      if (error) throw error;
      return data;
    }
    localStore.notifications.unshift(record);
    return record;
  },

  async listNotifications({ userId, guestSessionId, limit = 50 }) {
    if (!env.localDevMode) {
      let q = getSupabaseAdmin().from('notifications').select('*');
      if (userId) q = q.eq('user_id', userId);
      else if (guestSessionId) q = q.eq('guest_session_id', guestSessionId);
      else return [];
      const { data, error } = await q.order('created_at', { ascending: false }).limit(limit);
      if (error) throw error;
      return data;
    }
    return localStore.notifications
      .filter((n) => (userId && n.user_id === userId) || (guestSessionId && n.guest_session_id === guestSessionId))
      .slice(0, limit);
  },

  async addAuditLog(entry) {
    const record = { id: randomUUID(), status: 'success', details: {}, created_at: new Date().toISOString(), ...entry };
    if (!env.localDevMode) {
      await getSupabaseAdmin().from('audit_logs').insert(record);
      return record;
    }
    localStore.audit_logs.unshift(record);
    if (localStore.audit_logs.length > 1000) localStore.audit_logs.length = 1000;
    return record;
  },

  async listAuditLogs(limit = 100) {
    if (!env.localDevMode) {
      const { data, error } = await getSupabaseAdmin()
        .from('audit_logs')
        .select('*')
        .order('created_at', { ascending: false })
        .limit(limit);
      if (error) throw error;
      return data;
    }
    return localStore.audit_logs.slice(0, limit);
  }
};
