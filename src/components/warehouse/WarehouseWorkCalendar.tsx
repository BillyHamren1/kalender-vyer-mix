import React, { useEffect, useMemo, useRef, useState } from 'react';
import FullCalendar from '@fullcalendar/react';
import luxonPlugin from '@fullcalendar/luxon3';
import { WAREHOUSE_TIME_ZONE, warehouseTimeOf, warehouseDateOf } from '@/lib/warehouse/warehouseTime';
import dayGridPlugin from '@fullcalendar/daygrid';
import interactionPlugin, { type EventResizeDoneArg } from '@fullcalendar/interaction';
import timeGridPlugin from '@fullcalendar/timegrid';
import type { EventClickArg, EventContentArg, EventDropArg } from '@fullcalendar/core';
import { format } from 'date-fns';
import { sv } from 'date-fns/locale';
import { Clock3, MapPin, PackageCheck } from 'lucide-react';
import { toast } from 'sonner';
import type { CalendarEvent } from '@/components/Calendar/ResourceData';
import { getEventDotClass, getEventCardClass } from '@/components/Calendar/ResourceData';
import { updateWarehouseCalendarEvent } from '@/services/warehouseCalendarService';
import QuickAssignStaffPopover from '@/components/warehouse-ops/QuickAssignStaffPopover';
import './WarehouseWorkCalendar.css';

export type WarehouseCalendarView = 'day' | 'weekly' | 'monthly' | 'list';

interface Props {
  events: CalendarEvent[];
  currentDate: Date;
  viewMode: WarehouseCalendarView;
  isLoading: boolean;
  onRefresh: () => Promise<void>;
  onOpenBooking: (bookingId: string) => void;
  onOpenDay: (date: Date) => void;
  onOpenEvent?: (event: CalendarEvent) => void;
}

const fullCalendarView: Record<Exclude<WarehouseCalendarView, 'list'>, string> = {
  day: 'timeGridDay',
  weekly: 'timeGridWeek',
  monthly: 'dayGridMonth',
};

const ACTIVITY_LABELS: Record<string, string> = {
  packing: 'Packning',
  delivery: 'Utleverans',
  return: 'Retur',
  inventory: 'Inventering',
  unpacking: 'Uppackning',
  internal_task: 'Lageruppgift',
  transport: 'Transport',
  transport_out: 'Transport ut',
  transport_in: 'Transport in',
};

type ExtendedProps = Record<string, unknown>;

const extendedPropsOf = (value: unknown): ExtendedProps =>
  value && typeof value === 'object' ? (value as ExtendedProps) : {};

const optionalText = (value: unknown): string | undefined =>
  value === null || value === undefined || value === '' ? undefined : String(value);

const crewNamesFrom = (value: unknown): string[] =>
  optionalText(value)
    ?.split(',')
    .map((name) => name.trim())
    .filter(Boolean) ?? [];

const EventCard: React.FC<{ info: EventContentArg }> = ({ info }) => {
  const props = extendedPropsOf(info.event.extendedProps);
  const activityType = String(props.eventType || props.activityType || 'internal_task');
  const activityLabel = optionalText(props.warehouseActivityLabel) || ACTIVITY_LABELS[activityType] || 'Lagerjobb';
  const bookingNumber = optionalText(props.bookingNumber);
  const bookingTitle = optionalText(props.bookingTitle);
  const displayTitle = (bookingTitle || info.event.title).replace(/^(Packning|Utleverans|Återleverans|Retur|Inventering|Upppackning|Uppackning)\s*[-–]\s*/i, '');
  const timeLabel = optionalText(props.timeLabel);
  const packedLabel = optionalText(props.packedLabel);
  const crewLabel = optionalText(props.crewLabel);
  const crewFullLabel = optionalText(props.crewFullLabel);
  const phaseContext = optionalText(props.phaseContext);
  const isTransport = props.isTransport === true;
  const isUnstaffed = !isTransport && Number(props.crewCount || 0) === 0;
  const changed = props.has_source_changes === true;

  return (
    <div title={`${activityLabel} · ${bookingTitle || info.event.title} · ${timeLabel || info.timeText}`} className={`warehouse-fc-event ${getEventCardClass(activityType)} ${changed ? 'warehouse-fc-event--changed' : ''}`}>
      <div className="warehouse-fc-event__topline">
        <span className={`h-2 w-2 rounded-full shrink-0 ${getEventDotClass(activityType)}`} />
        <span className="truncate font-semibold">{activityLabel}</span>
        {bookingNumber && <span className="ml-auto truncate tabular-nums">{bookingNumber}</span>}
      </div>
      <div className="warehouse-fc-event__title">{displayTitle}</div>
      {changed && <div className="warehouse-fc-event__warning" title={optionalText(props.change_details)}>
        {optionalText(props.change_details) || 'Bokningsdatum ändrat – kontrollera lagerplanen'}
      </div>}
      {phaseContext && <div className="warehouse-fc-event__phase">{phaseContext}</div>}
      <div className="warehouse-fc-event__meta">
        <span>{timeLabel || info.timeText}</span>
        {packedLabel && (
          <span className="warehouse-fc-event__progress inline-flex items-center gap-1">
            <PackageCheck className="h-3 w-3" /> {packedLabel}
          </span>
        )}
      </div>
      <div className="warehouse-fc-event__summary">{isTransport ? 'Transport' : isUnstaffed ? 'Obemannat' : crewLabel}</div>
      {crewLabel && (
        <div className="warehouse-fc-event__crew" title={crewFullLabel}>
          <QuickAssignStaffPopover
            warehouseEventId={info.event.id}
            packingName={bookingNumber || bookingTitle || info.event.title}
            assignedNames={crewNamesFrom(crewFullLabel)}
            label={crewLabel}
            muted={false}
          />
        </div>
      )}
      {isUnstaffed && (
        <div className="warehouse-fc-event__warning">
          <QuickAssignStaffPopover
            warehouseEventId={info.event.id}
            packingName={bookingNumber || bookingTitle || info.event.title}
            assignedNames={[]}
            label="Bemanna"
            muted
          />
        </div>
      )}
    </div>
  );
};

const WarehouseWorkCalendar: React.FC<Props> = ({
  events,
  currentDate,
  viewMode,
  isLoading,
  onRefresh,
  onOpenBooking,
  onOpenDay,
  onOpenEvent,
}) => {
  const calendarRef = useRef<FullCalendar>(null);
  const [savingEventId, setSavingEventId] = useState<string | null>(null);

  const formattedEvents = useMemo(
    () =>
      events.map((event) => {
        const props = extendedPropsOf(event.extendedProps);
        const eventType = event.eventType || (props.eventType as string | undefined) || 'internal_task';
        const isTransport = props.isTransport === true || event.id.startsWith('transport-');
        return {
          ...event,
          editable: !isTransport,
          startEditable: !isTransport,
          durationEditable: !isTransport,
          backgroundColor: 'transparent',
          borderColor: 'transparent',
          textColor: 'inherit',
          extendedProps: {
            ...props,
            eventType,
            activityType: eventType,
            bookingId: event.bookingId,
            bookingNumber: event.bookingNumber || props.bookingNumber,
          },
        };
      }),
    [events],
  );

  useEffect(() => {
    if (viewMode === 'list') return;
    const api = calendarRef.current?.getApi();
    if (!api) return;
    api.changeView(fullCalendarView[viewMode], format(currentDate, 'yyyy-MM-dd'));
  }, [currentDate, viewMode]);

  const persistMove = async (
    eventId: string,
    start: Date | null,
    end: Date | null,
    revert: () => void,
  ) => {
    if (!start) {
      revert();
      return;
    }
    const safeEnd = end || new Date(start.getTime() + 60 * 60 * 1000);
    setSavingEventId(eventId);
    try {
      await updateWarehouseCalendarEvent(eventId, {
        start_time: start.toISOString(),
        end_time: safeEnd.toISOString(),
      });
      await onRefresh();
      toast.success('Lagerjobbet flyttades');
    } catch (error) {
      console.error('[WarehouseWorkCalendar] move failed', error);
      revert();
      toast.error('Kunde inte flytta lagerjobbet');
    } finally {
      setSavingEventId(null);
    }
  };

  const handleDrop = (info: EventDropArg) => {
    void persistMove(info.event.id, info.event.start, info.event.end, info.revert);
  };

  const handleResize = (info: EventResizeDoneArg) => {
    void persistMove(info.event.id, info.event.start, info.event.end, info.revert);
  };

  const handleEventClick = (info: EventClickArg) => {
    const sourceEvent = events.find((event) => event.id === info.event.id);
    if (onOpenEvent && sourceEvent) {
      onOpenEvent(sourceEvent);
      return;
    }
    const props = extendedPropsOf(info.event.extendedProps);
    const bookingId = props.bookingId || props.booking_id;
    if (bookingId) onOpenBooking(String(bookingId));
  };

  const sortedEvents = useMemo(
    () => [...events].sort((a, b) => String(a.start).localeCompare(String(b.start))),
    [events],
  );
  const groupedList = useMemo(() => {
    const groups = new Map<string, CalendarEvent[]>();
    for (const event of sortedEvents) {
      const key = warehouseDateOf(event.start) || '';
      const day = groups.get(key) || [];
      day.push(event);
      groups.set(key, day);
    }
    return groups;
  }, [sortedEvents]);

  if (viewMode === 'list') {
    return (
      <div className="min-h-0 flex-1 overflow-auto rounded-lg border border-border/60 bg-card">
        {groupedList.size === 0 ? (
          <p className="p-8 text-center text-sm text-muted-foreground">Inga lagerjobb i perioden.</p>
        ) : (
          Array.from(groupedList.entries()).map(([date, dayEvents]) => (
            <section key={date} className="border-b border-border/60 last:border-b-0">
              <div className="sticky top-0 z-10 bg-muted/90 px-4 py-2 text-sm font-semibold capitalize backdrop-blur">
                {format(new Date(`${date}T12:00:00`), 'EEEE d MMMM', { locale: sv })}
              </div>
              <div className="divide-y divide-border/50">
                {dayEvents.map((event) => {
                  const props = extendedPropsOf(event.extendedProps);
                  const eventType = event.eventType || 'internal_task';
                  const isTransport = props.isTransport === true;
                  const changed = props.has_source_changes === true;
                  const unstaffed = !isTransport && Number(props.crewCount || 0) === 0;
                  const activityLabel = optionalText(props.warehouseActivityLabel);
                  const bookingTitle = optionalText(props.bookingTitle);
                  const crewLabel = optionalText(props.crewLabel);
                  const phaseContext = optionalText(props.phaseContext);
                  const crewFullLabel = optionalText(props.crewFullLabel);
                  return (
                    <div
                      key={event.id}
                      className="grid w-full grid-cols-[90px_1fr_auto] items-center gap-3 px-4 py-3 text-left hover:bg-accent/40"
                    >
                      <span className="inline-flex items-center gap-1 text-xs font-semibold tabular-nums">
                        <Clock3 className="h-3.5 w-3.5 text-muted-foreground" />
                        {warehouseTimeOf(event.start)}–{warehouseTimeOf(event.end)}
                      </span>
                      <button
                        type="button"
                        onClick={() => onOpenEvent ? onOpenEvent(event) : event.bookingId && onOpenBooking(event.bookingId)}
                        className="min-w-0 text-left"
                      >
                        <span className="flex items-center gap-2 text-xs font-semibold">
                          <span className={`h-2 w-2 rounded-full ${getEventDotClass(eventType)}`} />
                          {activityLabel || ACTIVITY_LABELS[eventType] || 'Lagerjobb'}
                          {event.bookingNumber && <span className="text-muted-foreground">{event.bookingNumber}</span>}
                        </span>
                        <span className="mt-0.5 block truncate text-sm font-medium">
                          {bookingTitle || event.title}
                        </span>
                        {changed && <div className="warehouse-fc-event__warning" title={optionalText(props.change_details)}>
                          {optionalText(props.change_details) || 'Bokningsdatum ändrat – kontrollera lagerplanen'}
                        </div>}
                        {phaseContext && (
                          <span className="mt-0.5 block truncate text-xs text-muted-foreground">
                            {phaseContext}
                          </span>
                        )}
                        {event.deliveryAddress && (
                          <span className="mt-0.5 flex items-center gap-1 truncate text-xs text-muted-foreground">
                            <MapPin className="h-3 w-3 shrink-0" /> {event.deliveryAddress}
                          </span>
                        )}
                      </button>
                      <span className="text-right text-xs">
                        {isTransport ? (
                          <span className="inline-flex items-center gap-1 text-muted-foreground">Transport</span>
                        ) : (
                          <QuickAssignStaffPopover
                            warehouseEventId={event.id}
                            packingName={event.bookingNumber || bookingTitle || event.title}
                            assignedNames={crewNamesFrom(crewFullLabel)}
                            label={unstaffed ? 'Bemanna' : crewLabel || 'Bemanna'}
                            muted={unstaffed}
                          />
                        )}
                      </span>
                    </div>
                  );
                })}
              </div>
            </section>
          ))
        )}
      </div>
    );
  }

  return (
    <div className={`warehouse-work-calendar ${viewMode === 'weekly' ? 'warehouse-work-calendar--week' : ''} relative min-h-0 flex-1 overflow-hidden rounded-lg border border-border/60 bg-card`}>
      {(isLoading || savingEventId) && (
        <div className="pointer-events-none absolute right-3 top-3 z-30 rounded-full border bg-background/95 px-3 py-1 text-xs font-medium shadow-sm">
          {savingEventId ? 'Sparar…' : 'Laddar…'}
        </div>
      )}
      <FullCalendar
        ref={calendarRef}
        plugins={[dayGridPlugin, timeGridPlugin, interactionPlugin, luxonPlugin]}
        initialView={fullCalendarView[viewMode]}
        initialDate={format(currentDate, 'yyyy-MM-dd')}
        headerToolbar={false}
        locale="sv"
        timeZone={WAREHOUSE_TIME_ZONE}
        firstDay={1}
        weekends
        height="100%"
        expandRows
        nowIndicator
        allDaySlot={false}
        slotMinTime="00:00:00"
        scrollTime="07:00:00"
        slotMaxTime="24:00:00"
        slotDuration="00:30:00"
        slotLabelInterval="01:00:00"
        events={formattedEvents}
        editable
        eventDurationEditable
        eventStartEditable
        slotEventOverlap={false}
        eventMaxStack={viewMode === 'weekly' ? 2 : 8}
        moreLinkText={(count) => `+${count} fler jobb`}
        moreLinkContent={(info) => <span title={`Visa ${info.num} fler jobb`}>+{info.num}<span className="warehouse-more-caption"> jobb</span></span>}
        eventDrop={handleDrop}
        eventResize={handleResize}
        eventClick={handleEventClick}
        eventContent={(info) => <EventCard info={info} />}
        dateClick={(info) => viewMode === 'monthly' && onOpenDay(new Date(`${info.dateStr.slice(0, 10)}T12:00:00`))}
        dayMaxEvents={viewMode === 'monthly' ? 4 : false}
        moreLinkClick="popover"
        eventTimeFormat={{ hour: '2-digit', minute: '2-digit', hour12: false }}
        dayHeaderFormat={
          viewMode === 'monthly'
            ? { weekday: 'short' }
            : viewMode === 'day'
            ? { weekday: 'long', day: 'numeric', month: 'long' }
            : { weekday: 'short', day: 'numeric', month: 'short' }
        }
      />
    </div>
  );
};

export default WarehouseWorkCalendar;
