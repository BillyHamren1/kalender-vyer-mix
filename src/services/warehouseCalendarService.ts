import { DateTime } from 'luxon';
import { WAREHOUSE_TIME_ZONE, warehouseDateOf, warehouseDayBounds, warehouseTimeOf } from '@/lib/warehouse/warehouseTime';
import { supabase } from "@/integrations/supabase/client";

// Warehouse event types — only packing + return are shown in the warehouse calendar
export type WarehouseEventType = 'packing' | 'return' | 'internal_task';

// Default rules for warehouse events
const WAREHOUSE_RULES: Record<WarehouseEventType, {
  basedOn: 'rigDate' | 'eventDate' | 'rigDownDate';
  daysBefore?: number;
  daysAfter?: number;
  startHour: number;
  startMinute: number;
  durationHours: number;
}> = {
  packing: {
    basedOn: 'rigDate',
    daysBefore: 4,
    startHour: 8,
    startMinute: 0,
    durationHours: 3
  },
  return: {
    basedOn: 'rigDownDate',
    daysAfter: 1,
    startHour: 8,
    startMinute: 0,
    durationHours: 3
  },
  internal_task: {
    basedOn: 'rigDate',
    startHour: 8,
    startMinute: 0,
    durationHours: 3
  }
};

// Event type labels in Swedish
export const WAREHOUSE_EVENT_LABELS: Record<WarehouseEventType, string> = {
  packing: 'Packning',
  return: 'Retur',
  internal_task: 'Lageruppgift'
};

// Event type colors — must NOT overlap with planning colors (green/yellow/red)
export const WAREHOUSE_EVENT_COLORS: Record<WarehouseEventType, string> = {
  packing: '#E9D5FF',    // Lavender/purple
  return: '#C4B5FD',     // Violet
  internal_task: '#FEF3C7' // Amber soft
};

interface BookingData {
  id: string;
  booking_number?: string;
  client: string;
  rigdaydate?: string;
  eventdate?: string;
  rigdowndate?: string;
  deliveryaddress?: string;
  rig_start_time?: string;
  rig_end_time?: string;
  event_start_time?: string;
  event_end_time?: string;
  rigdown_start_time?: string;
  rigdown_end_time?: string;
}

// Calculate event datetime based on rules
function calculateEventDateTime(
  baseDate: string,
  rule: typeof WAREHOUSE_RULES[WarehouseEventType],
  customStartTime?: string,
  customEndTime?: string
): { start: Date; end: Date } {
  let date = DateTime.fromISO(baseDate, { zone: WAREHOUSE_TIME_ZONE }).startOf('day');
  if (rule.daysBefore) date = date.minus({ days: rule.daysBefore });
  if (rule.daysAfter) date = date.plus({ days: rule.daysAfter });
  const [hour, minute] = customStartTime ? customStartTime.split(':').map(Number) : [rule.startHour, rule.startMinute];
  const startAt = date.set({ hour, minute });
  const [endHour, endMinute] = customEndTime ? customEndTime.split(':').map(Number) : [0, 0];
  const endAt = customEndTime ? date.set({ hour: endHour, minute: endMinute }) : startAt.plus({ hours: rule.durationHours });
  const start = startAt.toJSDate();
  const end = endAt.toJSDate();

  return { start, end };
}

// Find next available 2h slot for return events on a given day (08:00, 10:00, 12:00, ...)
// Counts existing return events on the same local day (excluding this booking) and picks next slot.
const RETURN_SLOT_HOURS = 2;
const RETURN_FIRST_HOUR = 8;

async function findNextReturnSlot(
  baseStart: Date,
  excludeBookingId: string
): Promise<{ start: Date; end: Date }> {
  const bounds = warehouseDayBounds(warehouseDateOf(baseStart)!);

  const { data, error } = await supabase
    .from('warehouse_calendar_events')
    .select('id, start_time, booking_id')
    .eq('event_type', 'return')
    .eq('resource_id', 'warehouse')
    .gte('start_time', bounds.start)
    .lt('start_time', bounds.end);

  if (error) {
    console.warn('[WarehouseCalendar] slot lookup failed, using base time', error);
    const end = new Date(baseStart.getTime() + RETURN_SLOT_HOURS * 60 * 60 * 1000);
    return { start: baseStart, end };
  }

  const taken = (data || []).filter(e => e.booking_id !== excludeBookingId).length;
  const startHour = RETURN_FIRST_HOUR + taken * RETURN_SLOT_HOURS;
  const start = DateTime.fromJSDate(baseStart, { zone: WAREHOUSE_TIME_ZONE }).startOf('day').plus({ days: Math.floor(startHour / 24) }).set({ hour: startHour % 24 }).toJSDate();
  const end = new Date(start.getTime() + RETURN_SLOT_HOURS * 60 * 60 * 1000);
  return { start, end };
}

// Sync a booking to the warehouse calendar
export async function syncBookingToWarehouseCalendar(booking: BookingData): Promise<void> {
  console.log('[WarehouseCalendar] Syncing booking:', booking.id);
  
  // Need at least one date to create events
  if (!booking.rigdaydate && !booking.eventdate && !booking.rigdowndate) {
    console.log('[WarehouseCalendar] No dates found, skipping');
    return;
  }
  
  // Remove existing warehouse events for this booking
  await removeWarehouseEventsForBooking(booking.id);
  
  const eventsToCreate: Array<{
    booking_id: string;
    booking_number: string | null;
    title: string;
    start_time: string;
    end_time: string;
    resource_id: string;
    event_type: WarehouseEventType;
    delivery_address: string | null;
    source_rig_date: string | null;
    source_event_date: string | null;
    source_rigdown_date: string | null;
  }> = [];
  
  const clientName = booking.client || 'Okänd kund';
  const bookingNum = booking.booking_number || '';
  
  // Create packing event (based on rig date)
  if (booking.rigdaydate) {
    const rule = WAREHOUSE_RULES.packing;
    const { start, end } = calculateEventDateTime(booking.rigdaydate, rule);
    
    eventsToCreate.push({
      booking_id: booking.id,
      booking_number: bookingNum,
      title: clientName,
      start_time: start.toISOString(),
      end_time: end.toISOString(),
      resource_id: 'warehouse',
      event_type: 'packing',
      delivery_address: booking.deliveryaddress || null,
      source_rig_date: booking.rigdaydate,
      source_event_date: booking.eventdate || null,
      source_rigdown_date: booking.rigdowndate || null
    });
  }
  
  // Create return event (day after rigdown) — stagger by 2h slots from 08:00
  if (booking.rigdowndate) {
    const rule = WAREHOUSE_RULES.return;
    const { start: baseStart } = calculateEventDateTime(booking.rigdowndate, rule);
    const { start, end } = await findNextReturnSlot(baseStart, booking.id);

    eventsToCreate.push({
      booking_id: booking.id,
      booking_number: bookingNum,
      title: clientName,
      start_time: start.toISOString(),
      end_time: end.toISOString(),
      resource_id: 'warehouse',
      event_type: 'return',
      delivery_address: booking.deliveryaddress || null,
      source_rig_date: booking.rigdaydate || null,
      source_event_date: booking.eventdate || null,
      source_rigdown_date: booking.rigdowndate
    });
  }


  // Insert all events
  if (eventsToCreate.length > 0) {
    const { error } = await supabase
      .from('warehouse_calendar_events')
      .insert(eventsToCreate);
    
    if (error) {
      console.error('[WarehouseCalendar] Error creating events:', error);
      throw error;
    }
    
    console.log(`[WarehouseCalendar] Created ${eventsToCreate.length} warehouse events for booking ${booking.id}`);

    // Bridge: refresh concrete warehouse_assignments for any (date, team)
    // that was touched by these events.
    try {
      const { syncWarehouseAssignmentsForEvents } = await import('./warehouseAssignmentsSync');
      await syncWarehouseAssignmentsForEvents(eventsToCreate);
    } catch (e) {
      console.warn('[WarehouseCalendar] assignment sync after insert failed', e);
    }
  }
}

// Remove all warehouse events for a booking
export async function removeWarehouseEventsForBooking(bookingId: string): Promise<void> {
  // Capture affected (date, team) before deleting so we can refresh assignments.
  const { data: existing } = await supabase
    .from('warehouse_calendar_events')
    .select('id, start_time, resource_id')
    .eq('booking_id', bookingId);

  // Delete dependent warehouse_assignments first to avoid orphans.
  const eventIds = (existing || []).map((e: any) => e.id).filter(Boolean);
  if (eventIds.length > 0) {
    await supabase.from('warehouse_assignments').delete().in('warehouse_event_id', eventIds);
  }

  const { error } = await supabase
    .from('warehouse_calendar_events')
    .delete()
    .eq('booking_id', bookingId);
  
  if (error) {
    console.error('[WarehouseCalendar] Error removing events:', error);
    throw error;
  }

  // Recompute remaining staff assignments for the affected (date, team)s.
  try {
    const { syncWarehouseAssignmentsForEvents } = await import('./warehouseAssignmentsSync');
    await syncWarehouseAssignmentsForEvents(
      (existing || []).map((e: any) => ({ start_time: e.start_time, resource_id: e.resource_id })),
    );
  } catch (e) {
    console.warn('[WarehouseCalendar] assignment sync after delete failed', e);
  }
}

// Check for changes in staff calendar and mark warehouse events
export async function checkAndMarkWarehouseChanges(
  bookingId: string,
  newRigDate: string | null,
  newRigDownDate: string | null,
  newEventDate: string | null
): Promise<void> {
  console.log('[WarehouseCalendar] Checking for changes:', { bookingId, newRigDate, newRigDownDate, newEventDate });
  
  // Get existing warehouse events for this booking
  const { data: existingEvents, error } = await supabase
    .from('warehouse_calendar_events')
    .select('*')
    .eq('booking_id', bookingId);
  
  if (error || !existingEvents || existingEvents.length === 0) {
    console.log('[WarehouseCalendar] No existing events found');
    return;
  }
  
  const updates: Array<{ id: string; has_source_changes: boolean; change_details: string }> = [];
  
  for (const event of existingEvents) {
    // Skip if already manually adjusted
    if (event.manually_adjusted) continue;
    
    let hasChanges = false;
    let changeDetails = '';
    
    // Check rig date changes (affects packing and delivery)
    if ((event.event_type === 'packing' || event.event_type === 'delivery') && event.source_rig_date) {
      if (newRigDate && event.source_rig_date !== newRigDate) {
        hasChanges = true;
        changeDetails = `Montagedatum ändrat: ${event.source_rig_date} → ${newRigDate}`;
      }
    }
    
    // Check event date changes (affects event)
    if (event.event_type === 'event' && event.source_event_date) {
      if (newEventDate && event.source_event_date !== newEventDate) {
        hasChanges = true;
        changeDetails = `Eventdatum ändrat: ${event.source_event_date} → ${newEventDate}`;
      }
    }
    
    // Check rigdown date changes (affects return, inventory, unpacking)
    if (['return', 'inventory', 'unpacking'].includes(event.event_type) && event.source_rigdown_date) {
      if (newRigDownDate && event.source_rigdown_date !== newRigDownDate) {
        hasChanges = true;
        changeDetails = `Nedmonteringsdatum ändrat: ${event.source_rigdown_date} → ${newRigDownDate}`;
      }
    }
    
    if (hasChanges) {
      updates.push({
        id: event.id,
        has_source_changes: true,
        change_details: changeDetails
      });
    }
  }
  
  // Apply updates
  for (const update of updates) {
    await supabase
      .from('warehouse_calendar_events')
      .update({
        has_source_changes: update.has_source_changes,
        change_details: update.change_details
      })
      .eq('id', update.id);
  }
  
  if (updates.length > 0) {
    console.log(`[WarehouseCalendar] Marked ${updates.length} events as changed`);
  }
}

// Mark a warehouse event as viewed/acknowledged
export async function markWarehouseEventAsViewed(eventId: string): Promise<void> {
  const { error } = await supabase
    .from('warehouse_calendar_events')
    .update({ 
      has_source_changes: false,
      viewed: true 
    })
    .eq('id', eventId);
  
  if (error) {
    console.error('[WarehouseCalendar] Error marking as viewed:', error);
    throw error;
  }
}

// Mark event as manually adjusted
export async function markWarehouseEventAsAdjusted(eventId: string): Promise<void> {
  const { error } = await supabase
    .from('warehouse_calendar_events')
    .update({ 
      manually_adjusted: true,
      has_source_changes: false 
    })
    .eq('id', eventId);
  
  if (error) {
    console.error('[WarehouseCalendar] Error marking as adjusted:', error);
    throw error;
  }
}

// Update warehouse event times
export async function updateWarehouseCalendarEvent(
  eventId: string, 
  updates: { start_time?: string; end_time?: string }
): Promise<void> {
  const { data: before, error: beforeError } = await supabase
    .from('warehouse_calendar_events')
    .select('start_time, end_time, manually_adjusted, has_source_changes')
    .eq('id', eventId)
    .maybeSingle();

  if (beforeError || !before) {
    console.error('[WarehouseCalendar] Could not snapshot event before update:', beforeError);
    throw beforeError || new Error('warehouse_event_not_found');
  }

  const nextStart = updates.start_time ?? before.start_time;
  const nextEnd = updates.end_time ?? before.end_time;
  const assignmentDate = warehouseDateOf(nextStart);
  if (!assignmentDate || !Number.isFinite(Date.parse(nextEnd)) || Date.parse(nextEnd) <= Date.parse(nextStart)) {
    throw new Error('Invalid warehouse event time range');
  }

  const { error } = await supabase
    .from('warehouse_calendar_events')
    .update({
      ...updates,
      manually_adjusted: true,
      has_source_changes: false,
    })
    .eq('id', eventId);

  if (error) {
    console.error('[WarehouseCalendar] Error updating event:', error);
    throw error;
  }

  const { error: assignmentError } = await supabase
    .from('warehouse_assignments')
    .update({
      assignment_date: assignmentDate,
      start_time: warehouseTimeOf(nextStart),
      end_time: warehouseTimeOf(nextEnd),
    })
    .eq('warehouse_event_id', eventId);

  if (assignmentError) {
    // Keep event + concrete assignment consistent. This rollback touches only
    // the single event the manager just moved and never cascades to bookings.
    await supabase
      .from('warehouse_calendar_events')
      .update({
        start_time: before.start_time,
        end_time: before.end_time,
        manually_adjusted: before.manually_adjusted,
        has_source_changes: before.has_source_changes,
      })
      .eq('id', eventId);
    console.error('[WarehouseCalendar] Assignment update failed; event rolled back:', assignmentError);
    throw assignmentError;
  }
}

// Fetch warehouse events for a date range
export async function fetchWarehouseEvents(startDate: string, endDate: string, organizationId?: string | null) {
  if (!organizationId) return [];
  const events: any[] = [];
  // Paginate the bounded window so a busy calendar cannot silently drop jobs.
  for (let offset = 0; ; offset += 500) {
    const { data, error } = await supabase.from('warehouse_calendar_events').select('*')
      .eq('organization_id', organizationId)
      .lt('start_time', /^\d{4}-\d{2}-\d{2}$/.test(endDate) ? warehouseDayBounds(endDate).start : endDate)
      .gt('end_time', /^\d{4}-\d{2}-\d{2}$/.test(startDate) ? warehouseDayBounds(startDate).start : startDate)
      .order('start_time', { ascending: true }).order('id', { ascending: true })
      .range(offset, offset + 499);
    if (error) throw error;
    events.push(...(data || []));
    if ((data || []).length < 500) break;
  }
  const bookingIds = [...new Set(events.map(e => e.booking_id).filter(Boolean))];
  const inactive = new Set<string>();
  for (let offset = 0; offset < bookingIds.length; offset += 200) {
    const { data, error } = await supabase.from('bookings').select('id,status')
      .eq('organization_id', organizationId).in('id', bookingIds.slice(offset, offset + 200));
    if (error) throw error;
    for (const booking of data || []) {
      if (['CANCELLED', 'CANCELED', 'AVBOKAD', 'ARCHIVED', 'ARKIVERAD'].includes(String(booking.status).toUpperCase())) {
        inactive.add(booking.id);
      }
    }
  }
  // Keep the stored history and crew links; exclude only from the active calendar.
  return events.filter(event => !inactive.has(event.booking_id));
}

// Sync all existing bookings to warehouse calendar (for initial setup)
export async function syncAllBookingsToWarehouse(): Promise<{ synced: number; errors: number }> {
  console.log('[WarehouseCalendar] Starting full sync...');
  
  const { data: bookings, error } = await supabase
    .from('bookings')
    .select('*')
    .in('status', ['Bekräftad', 'Confirmed']);
  
  if (error) {
    console.error('[WarehouseCalendar] Error fetching bookings:', error);
    throw error;
  }
  
  let synced = 0;
  let errors = 0;
  
  for (const booking of bookings || []) {
    try {
      await syncBookingToWarehouseCalendar(booking);
      synced++;
    } catch (e) {
      console.error(`[WarehouseCalendar] Error syncing booking ${booking.id}:`, e);
      errors++;
    }
  }
  
  console.log(`[WarehouseCalendar] Full sync complete: ${synced} synced, ${errors} errors`);
  return { synced, errors };
}
