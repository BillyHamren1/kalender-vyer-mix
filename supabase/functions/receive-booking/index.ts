// @ts-nocheck
/**
 * receive-booking — Durable intake layer for Planning system.
 *
 * Responsibilities (and ONLY these):
 *   1. Validate API key
 *   2. Validate required fields (booking_id, organization_id)
 *   3. Validate event_type / payload shape
 *   4. Insert a persistent sync job into booking_sync_jobs
 *   5. Return acceptance or the revision-bound applied delivery status
 *
 * This function MUST NOT contain any Planning business logic.
 * It does NOT call import-bookings directly (no fire-and-forget).
 * The process-sync-jobs worker picks up pending jobs reliably.
 */
import { classifyDelivery } from '../_shared/productSyncScope.ts'
import { serve } from 'https://deno.land/std@0.168.0/http/server.ts'
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.49.4'
import {
  bookingSyncPriority,
  normalizeBookingSyncEvent,
} from '../_shared/bookingSyncPriority.ts'

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-api-key',
}

const VALID_EVENT_TYPES = [
  'booking.confirmed',
  'booking.updated',
  'booking.cancelled',
  'booking.offer',
  'booking.created',
] as const

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const timestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/i

async function wakeSyncWorker(
  supabaseUrl: string,
  serviceRoleKey: string,
  jobId: string,
): Promise<void> {
  try {
    const response = await fetch(`${supabaseUrl}/functions/v1/process-sync-jobs`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${serviceRoleKey}`,
      },
      body: JSON.stringify({ trigger: 'critical_webhook', job_id: jobId }),
    })
    if (!response.ok) {
      const detail = await response.text().catch(() => '')
      console.warn(
        `[receive-booking] critical worker wake failed status=${response.status} detail=${detail.substring(0, 300)}`,
      )
    }
  } catch (error) {
    // The durable queue remains authoritative; cron retries even if this
    // latency optimization fails.
    console.warn('[receive-booking] critical worker wake threw', error?.message ?? error)
  }
}
serve(async (req) => {
  const startTime = Date.now()

  if (req.method === 'OPTIONS') {
    return new Response(null, { headers: corsHeaders })
  }

  if (req.method !== 'POST') {
    return new Response(
      JSON.stringify({ error: 'Method not allowed' }),
      { status: 405, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    )
  }

  try {
    // ── 1. Validate API key ──────────────────────────────────────────────
    const apiKey = req.headers.get('x-api-key') || req.headers.get('authorization')?.replace('Bearer ', '')
    const webhookSecret = Deno.env.get('WEBHOOK_SECRET')

    if (!webhookSecret || apiKey !== webhookSecret) {
      console.error('[receive-booking] unauthorized attempt')
      return new Response(
        JSON.stringify({ error: 'Unauthorized' }),
        { status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }

    // ── 2. Parse and validate payload ────────────────────────────────────
    let body: Record<string, unknown>
    try {
      body = await req.json()
    } catch {
      return new Response(
        JSON.stringify({ error: 'Invalid JSON body' }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }

    const { booking_id, event_type, organization_id } = body as {
      booking_id?: string
      event_type?: string
      organization_id?: string
    }

    // ── 3. Validate required fields ──────────────────────────────────────
    if (!organization_id) {
      return new Response(
        JSON.stringify({ error: 'Missing required field: organization_id' }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }

    if (!booking_id) {
      return new Response(
        JSON.stringify({ error: 'Missing required field: booking_id' }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }

    // ── 4. Warn on unknown event_type ────────────────────────────────────
    if (event_type && !VALID_EVENT_TYPES.includes(event_type as any)) {
      console.warn(`[receive-booking] Unknown event_type="${event_type}" for booking=${booking_id}`)
    }

    // ── 5. Insert persistent sync job (with coalescing) ─────────────────
    const supabaseUrl = Deno.env.get('SUPABASE_URL')!
    const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
    const supabase = createClient(supabaseUrl, serviceRoleKey)

    if (body.action === 'delivery_status') {
      const { event_id, job_id, source_updated_at } = body
      if (typeof booking_id !== 'string'
        || typeof organization_id !== 'string' || !uuid.test(organization_id)
        || typeof event_id !== 'string' || !event_id.trim() || event_id.length > 128
        || typeof job_id !== 'string' || !uuid.test(job_id)
        || typeof source_updated_at !== 'string' || !timestamp.test(source_updated_at)
        || !Number.isFinite(Date.parse(source_updated_at))) {
        return new Response(
          JSON.stringify({ error: 'invalid_delivery_identity' }),
          { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        )
      }

      const { data: status, error } = await supabase.rpc('get_booking_delivery_status', {
        p_organization_id: organization_id,
        p_booking_id: booking_id,
        p_event_id: event_id,
        p_job_id: job_id,
        p_source_updated_at: source_updated_at,
      })
      if (error) {
        console.error('[receive-booking] delivery status lookup failed', error.code)
        return new Response(
          JSON.stringify({ error: 'delivery_status_unavailable' }),
          { status: 503, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        )
      }
      if (!status) {
        return new Response(
          JSON.stringify({ error: 'delivery_not_found' }),
          { status: 404, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        )
      }
      return new Response(
        JSON.stringify({ success: true, organization_id, booking_id, event_id, job_id, source_updated_at, status }),
        { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }

    // Normalize event_type so legacy "booking_updated" and new
    // "booking.updated" coalesce into the same logical bucket.
    const normalizedEventType = normalizeBookingSyncEvent(event_type)
    const priority = bookingSyncPriority(normalizedEventType)

    // One transactional RPC owns both coalescing and insertion. This removes
    // the SELECT -> INSERT race between webhooks and the incremental poller.
    // If a critical event meets an existing routine job, the existing job is
    // promoted instead of silently keeping its old event type and priority.
    // Leveransscope (Sales 19ae78963) sparas i SAMMA transaktion som jobbet,
    // revisionsbundet på event_id + source_updated_at. Ingen worker kan se
    // jobbet innan kvittot finns.
    const delivery = classifyDelivery(body)
    if (delivery.scope === 'partial' && (!delivery.eventId || !delivery.sourceUpdatedAt)) {
      console.error('[receive-booking] partial delivery without revision rejected', JSON.stringify({ booking_id, organization_id }))
      return new Response(
        JSON.stringify({ error: 'invalid_partial_delivery', detail: 'event_id and source_updated_at required' }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }
    const { data: enqueueRows, error: enqueueError } = await supabase.rpc(
      'enqueue_booking_sync_job_scoped',
      {
        p_booking_id: booking_id,
        p_organization_id: organization_id,
        p_event_type: normalizedEventType,
        p_priority: priority,
        p_scope: delivery.scope,
        p_event_id: delivery.scope === 'neutral' ? null : delivery.eventId,
        p_source_updated_at: delivery.scope === 'neutral' ? null : delivery.sourceUpdatedAt,
        p_wms_code: delivery.code,
      },
    )

    const job = Array.isArray(enqueueRows) ? enqueueRows[0] : enqueueRows
    if (enqueueError || !job?.job_id) {
      if (enqueueError?.code === '22023') {
        return new Response(
          JSON.stringify({ error: 'delivery_revision_conflict' }),
          { status: 409, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        )
      }
      console.error('[receive-booking] Failed to create sync job', JSON.stringify({
        booking_id,
        organization_id,
        error: enqueueError?.message ?? 'enqueue returned no job',
      }))
      return new Response(
        JSON.stringify({
          error: 'Failed to queue sync job',
          detail: enqueueError?.message ?? 'enqueue returned no job',
        }),
        { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }

    // ── 5b. Scope-kvitto skrevs atomiskt i enqueue ovan ─────────────────
    console.log('[receive-booking] delivery scope', JSON.stringify({
      job_id: job.job_id, booking_id, scope: delivery.scope, reason: delivery.reason,
      receipt: (job as any).receipt ?? null, source_updated_at: delivery.sourceUpdatedAt,
    }))

    // ── 6. Respond with 202 — job accepted ───────────────────────────────
    console.log('[receive-booking] Job accepted', JSON.stringify({
      job_id: job.job_id,
      booking_id,
      organization_id,
      event_type: job.job_event_type,
      priority: job.job_priority,
      coalesced: job.coalesced,
      duration_ms: Date.now() - startTime,
    }))

    // Every accepted Booking change should become visible immediately.
    // The durable queue and cron still guarantee recovery if this wake fails.
    if (job.receipt !== 'full_replay' || job.job_status === 'pending') {
      EdgeRuntime.waitUntil(wakeSyncWorker(supabaseUrl, serviceRoleKey, job.job_id))
    }

    return new Response(
      JSON.stringify({
        success: true,
        accepted: true,
        job_id: job.job_id,
        booking_id,
        event_type: job.job_event_type,
        priority: job.job_priority,
        coalesced: job.coalesced,
        status: job.job_status,
        ...(delivery.scope === 'full' ? { delivery_status_version: 1 } : {}),
      }),
      { status: 202, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    )
  } catch (error) {
    console.error('[receive-booking] Unhandled error', error.message)
    return new Response(
      JSON.stringify({ error: 'Internal server error', message: error.message }),
      { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    )
  }
})
