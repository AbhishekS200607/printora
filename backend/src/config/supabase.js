import { createClient } from '@supabase/supabase-js';
import { env } from './env.js';
import { sha256, hashPassword } from '../utils/crypto.js';

let supabaseAdmin = null;
let supabasePublic = null;

export function getSupabaseAdmin() {
  if (env.localDevMode) return null;
  if (!supabaseAdmin) {
    supabaseAdmin = createClient(env.supabaseUrl, env.supabaseServiceRoleKey, {
      auth: { autoRefreshToken: false, persistSession: false }
    });
  }
  return supabaseAdmin;
}

export function getSupabasePublic() {
  if (env.localDevMode) return null;
  if (!supabasePublic) {
    supabasePublic = createClient(env.supabaseUrl, env.supabaseAnonKey, {
      auth: { autoRefreshToken: false, persistSession: false }
    });
  }
  return supabasePublic;
}

/**
 * Local in-memory database store used ONLY when LOCAL_DEV_MODE=true or NODE_ENV=test
 * (e.g., when no live Supabase instance is configured yet).
 * Mirrors the exact PostgreSQL schema, constraints, and atomic operations.
 */
function createInitialLocalStore() {
  const now = new Date().toISOString();
  const adminId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const userId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

  return {
    profiles: new Map([
      [adminId, {
        id: adminId,
        email: 'admin@smartprint.local',
        password_hash: hashPassword('Admin@12345'),
        full_name: 'Printora Administrator',
        role: 'admin',
        default_color_mode: 'bw',
        default_duplex: false,
        default_paper_size: 'A4',
        is_active: true,
        created_at: now,
        updated_at: now
      }],
      [userId, {
        id: userId,
        email: 'student@smartprint.local',
        password_hash: hashPassword('Student@12345'),
        full_name: 'Demo Student',
        role: 'user',
        default_color_mode: 'bw',
        default_duplex: true,
        default_paper_size: 'A4',
        is_active: true,
        created_at: now,
        updated_at: now
      }]
    ]),
    user_sessions: new Map(),
    guest_sessions: new Map(),
    printers: new Map([
      ['11111111-1111-4111-8111-111111111101', {
        id: '11111111-1111-4111-8111-111111111101',
        station_code: 'LIB-01',
        name: 'Central Library Station 01',
        location: 'Ground Floor, Main Library',
        driver_type: 'virtual',
        status: 'online',
        status_message: 'Ready to print',
        paper_level: 92,
        paper_sheets: 460,
        paper_capacity_sheets: 500,
        toner_level: 88,
        pages_per_minute: 18,
        agent_token_hash: sha256('agent-secret-lib-01'),
        active_lease_job_id: null,
        lease_expires_at: null,
        last_heartbeat_at: now,
        is_enabled: true,
        created_at: now,
        updated_at: now
      }],
      ['11111111-1111-4111-8111-111111111102', {
        id: '11111111-1111-4111-8111-111111111102',
        station_code: 'ENG-02',
        name: 'Engineering Block Station 02',
        location: 'CS Department Lobby',
        driver_type: 'virtual',
        status: 'online',
        status_message: 'Ready to print',
        paper_level: 76,
        paper_sheets: 380,
        paper_capacity_sheets: 500,
        toner_level: 82,
        pages_per_minute: 14,
        agent_token_hash: sha256('agent-secret-eng-02'),
        active_lease_job_id: null,
        lease_expires_at: null,
        last_heartbeat_at: now,
        is_enabled: true,
        created_at: now,
        updated_at: now
      }],
      ['11111111-1111-4111-8111-111111111103', {
        id: '11111111-1111-4111-8111-111111111103',
        station_code: 'HOSTEL-03',
        name: 'Hostel Common Room 03',
        location: 'North Wing Study Hall',
        driver_type: 'virtual',
        status: 'offline',
        status_message: 'Scheduled standby',
        paper_level: 45,
        paper_sheets: 225,
        paper_capacity_sheets: 500,
        toner_level: 60,
        pages_per_minute: 12,
        agent_token_hash: sha256('agent-secret-hostel-03'),
        active_lease_job_id: null,
        lease_expires_at: null,
        last_heartbeat_at: now,
        is_enabled: true,
        created_at: now,
        updated_at: now
      }]
    ]),
    printer_capabilities: new Map([
      ['11111111-1111-4111-8111-111111111101', {
        printer_id: '11111111-1111-4111-8111-111111111101',
        supports_color: true,
        supports_bw: true,
        supports_duplex: true,
        supported_paper_sizes: ['A4', 'A3', 'Letter'],
        max_copies: 50,
        max_pages_per_job: 200,
        updated_at: now
      }],
      ['11111111-1111-4111-8111-111111111102', {
        printer_id: '11111111-1111-4111-8111-111111111102',
        supports_color: false,
        supports_bw: true,
        supports_duplex: true,
        supported_paper_sizes: ['A4', 'Letter'],
        max_copies: 30,
        max_pages_per_job: 150,
        updated_at: now
      }],
      ['11111111-1111-4111-8111-111111111103', {
        printer_id: '11111111-1111-4111-8111-111111111103',
        supports_color: false,
        supports_bw: true,
        supports_duplex: false,
        supported_paper_sizes: ['A4'],
        max_copies: 20,
        max_pages_per_job: 100,
        updated_at: now
      }]
    ]),
    pricing_rules: [
      { id: 'pr-a4-bw-s', paper_size: 'A4', color_mode: 'bw', duplex: false, price_per_page_paise: 200, duplex_discount_paise: 0, is_active: true },
      { id: 'pr-a4-bw-d', paper_size: 'A4', color_mode: 'bw', duplex: true, price_per_page_paise: 150, duplex_discount_paise: 50, is_active: true },
      { id: 'pr-a4-cl-s', paper_size: 'A4', color_mode: 'color', duplex: false, price_per_page_paise: 800, duplex_discount_paise: 0, is_active: true },
      { id: 'pr-a4-cl-d', paper_size: 'A4', color_mode: 'color', duplex: true, price_per_page_paise: 700, duplex_discount_paise: 100, is_active: true },
      { id: 'pr-a3-bw-s', paper_size: 'A3', color_mode: 'bw', duplex: false, price_per_page_paise: 400, duplex_discount_paise: 0, is_active: true },
      { id: 'pr-a3-bw-d', paper_size: 'A3', color_mode: 'bw', duplex: true, price_per_page_paise: 350, duplex_discount_paise: 50, is_active: true },
      { id: 'pr-a3-cl-s', paper_size: 'A3', color_mode: 'color', duplex: false, price_per_page_paise: 1500, duplex_discount_paise: 0, is_active: true },
      { id: 'pr-a3-cl-d', paper_size: 'A3', color_mode: 'color', duplex: true, price_per_page_paise: 1350, duplex_discount_paise: 150, is_active: true },
      { id: 'pr-lt-bw-s', paper_size: 'Letter', color_mode: 'bw', duplex: false, price_per_page_paise: 200, duplex_discount_paise: 0, is_active: true },
      { id: 'pr-lt-bw-d', paper_size: 'Letter', color_mode: 'bw', duplex: true, price_per_page_paise: 150, duplex_discount_paise: 50, is_active: true },
      { id: 'pr-lt-cl-s', paper_size: 'Letter', color_mode: 'color', duplex: false, price_per_page_paise: 800, duplex_discount_paise: 0, is_active: true },
      { id: 'pr-lt-cl-d', paper_size: 'Letter', color_mode: 'color', duplex: true, price_per_page_paise: 700, duplex_discount_paise: 100, is_active: true }
    ],
    print_jobs: new Map(),
    print_job_events: [],
    print_files: new Map(),
    file_blobs: new Map(),
    signed_tokens: new Map(),
    payments: new Map(),
    payment_events: new Map(),
    notifications: [],
    receipts: new Map(),
    audit_logs: [],
    system_settings: new Map([
      ['maintenance_mode', { key: 'maintenance_mode', value: { enabled: false, message: '' }, updated_at: now }],
      ['max_pdf_size_mb', { key: 'max_pdf_size_mb', value: 20, updated_at: now }],
      ['temp_file_ttl_minutes', { key: 'temp_file_ttl_minutes', value: 30, updated_at: now }],
      ['allow_real_payments', { key: 'allow_real_payments', value: false, updated_at: now }],
      ['upi_checkout_config', {
        key: 'upi_checkout_config',
        value: {
          recipientName: 'Printora Test Campus',
          upiId: 'printora.test@okaxis',
          environment: 'test',
          bankApprovedMerchant: false,
          merchantCode: 'TEST-CAMPUS-01'
        },
        updated_at: now
      }]
    ]),
    rate_limit_buckets: new Map()
  };
}

export const localStore = createInitialLocalStore();

export function resetLocalStore() {
  const fresh = createInitialLocalStore();
  for (const key of Object.keys(fresh)) {
    localStore[key] = fresh[key];
  }
}
