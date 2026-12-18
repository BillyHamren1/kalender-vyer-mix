import { normalizeWarehouseWorkEventType } from '@/lib/warehouse/warehouseWorkEvents';
import WarehouseJobSheet, { type WarehouseJobTarget } from '@/components/warehouse/WarehouseJobSheet';
import { warehouseTimeOf } from '@/lib/warehouse/warehouseTime';
import { CalendarDays, UsersRound } from 'lucide-react';
import React, { useEffect, useMemo, useState } from 'react';
import { format, parseISO, startOfMonth, startOfWeek } from 'date-fns';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { TooltipProvider } from '@/components/ui/tooltip';
import WeekNavigation from '@/components/Calendar/WeekNavigation';
import WarehouseDayNavigationHeader from '@/components/Calendar/WarehouseDayNavigationHeader';
import WarehouseEventFilter, {
  type WarehouseEventTypeFilter,
  WAREHOUSE_EVENT_TYPE_FILTERS,
} from '@/components/Calendar/WarehouseEventFilter';
import type { CalendarEvent } from '@/components/Calendar/ResourceData';
import WarehousePersonnelView from '@/components/warehouse/WarehousePersonnelView';
import WarehouseWorkCalendar, {
  type WarehouseCalendarView,
} from '@/components/warehouse/WarehouseWorkCalendar';
import { useWarehouseCalendarEvents, type WarehouseEvent } from '@/hooks/useWarehouseCalendarEvents';
import { useTransportCalendarEvents } from '@/hooks/useTransportCalendarEvents';
import {
  useWarehouseBookingTitles,
  useWarehouseEventCrew,
  useWarehousePackingStats,
} from '@/hooks/useWarehouseCardMeta';
import { usePlannerSync } from '@/stores/plannerStore';
import type { WarehousePlanningMode } from '@/lib/warehouse/warehouseCalendarDisplay';

const WAREHOUSE_ACTIVITY_LABELS: Record<string, string> = {
  packing: 'Packning',
  return: 'Retur',
  delivery: 'Utleverans',
  unpacking: 'Uppackning',
  inventory: 'Inventering',
  internal_task: 'Lageruppgift',
};

const formatPhaseDate = (value: string | null | undefined): string | null => {
  if (!value) return null;
  const date = parseISO(value);
  if (Number.isNaN(date.getTime())) return null;
  return format(date, 'd MMM');
};

const phaseContext = (event: WarehouseEvent): string | undefined => {
  const parts = [
    ['Rigg', formatPhaseDate(event.source_rig_date)],
    ['Event', formatPhaseDate(event.source_event_date)],
    ['Riv', formatPhaseDate(event.source_rigdown_date)],
  ]
    .filter(([, value]) => !!value)
    .map(([label, value]) => label + ': ' + value);
  return parts.length ? parts.join(' · ') : undefined;
};

const warehouseEventToCalendarEvent = (event: WarehouseEvent): CalendarEvent => ({
  id: event.id,
  title: event.title,
  start: event.start_time,
  end: event.end_time,
  // The classic warehouse calendar has no user-facing team/resource columns.
  // Keep the technical resource only in extendedProps for compatibility.
  resourceId: 'warehouse',
  bookingId: event.booking_id || undefined,
  bookingNumber: event.booking_number || undefined,
  eventType: (normalizeWarehouseWorkEventType(event.event_type) || event.event_type) as CalendarEvent['eventType'],
  deliveryAddress: event.delivery_address || undefined,
  viewed: event.viewed,
  extendedProps: {
    bookingNumber: event.booking_number || undefined,
    booking_id: event.booking_id || undefined,
    technicalResourceId: event.resource_id,
    deliveryCity: event.delivery_address?.split(',')[0] || undefined,
    has_source_changes: event.has_source_changes,
    manually_adjusted: event.manually_adjusted,
    change_details: event.change_details || undefined,
    phaseContext: phaseContext(event),
    warehouseActivityLabel: WAREHOUSE_ACTIVITY_LABELS[normalizeWarehouseWorkEventType(event.event_type) || event.event_type] || 'Lagerjobb',
    timeLabel: warehouseTimeOf(event.start_time) + '–' + warehouseTimeOf(event.end_time),
  },
});

const eventProps = (event: CalendarEvent): Record<string, unknown> =>
  (event.extendedProps || {}) as Record<string, unknown>;

type WarehousePersonnelViewMode = 'day' | 'weekly';
const PERSONNEL_VIEW_OPTIONS = [
  { key: 'day' as const, label: 'Dag sida vid sida' },
  { key: 'weekly' as const, label: 'Veckoöversikt' },
];

const WarehouseCalendarPage = () => {
  const navigate = useNavigate();
  const [jobTarget, setJobTarget] = useState<WarehouseJobTarget | null>(null);
  const [searchParams, setSearchParams] = useSearchParams();
  const [viewMode, setViewMode] = useState<WarehouseCalendarView>('weekly');
  const [planningMode, setPlanningMode] = useState<WarehousePlanningMode>(() =>
    searchParams.get('planning') === 'personnel' ? 'personnel' : 'calendar',
  );
  const [personnelViewMode, setPersonnelViewMode] = useState<WarehousePersonnelViewMode>(() =>
    searchParams.get('personnelView') === 'day' ? 'day' : 'weekly',
  );
  const [selectedDate, setSelectedDate] = useState(() =>
    startOfWeek(new Date(), { weekStartsOn: 1 }),
  );
  const [monthlyDate, setMonthlyDate] = useState(() => startOfMonth(new Date()));
  const [eventTypeFilters, setEventTypeFilters] = useState<WarehouseEventTypeFilter[]>(() => {
    const stored = localStorage.getItem('warehouseEventTypeFilters');
    if (!stored) return [...WAREHOUSE_EVENT_TYPE_FILTERS];
    try {
      const parsed = JSON.parse(stored) as string[];
      const valid = parsed.filter((value) =>
        (WAREHOUSE_EVENT_TYPE_FILTERS as string[]).includes(value),
      ) as WarehouseEventTypeFilter[];
      return valid.length > 0 ? valid : [...WAREHOUSE_EVENT_TYPE_FILTERS];
    } catch {
      return [...WAREHOUSE_EVENT_TYPE_FILTERS];
    }
  });
  const syncToStore = usePlannerSync();

  useEffect(() => {
    localStorage.setItem('warehouseEventTypeFilters', JSON.stringify(eventTypeFilters));
  }, [eventTypeFilters]);

  useEffect(() => {
    syncToStore({ selectedDate, viewMode });
  }, [selectedDate, syncToStore, viewMode]);

  useEffect(() => {
    const dateParam = searchParams.get('date');
    const viewParam = searchParams.get('view');
    const requestedPlanningMode =
      searchParams.get('planning') === 'personnel' ? 'personnel' : 'calendar';
    const requestedPersonnelView = searchParams.get('personnelView') === 'day' ? 'day' : 'weekly';
    setPlanningMode(requestedPlanningMode);
    setPersonnelViewMode(requestedPersonnelView);
    if (!dateParam) return;
    const parsed = parseISO(dateParam);
    if (Number.isNaN(parsed.getTime())) return;
    const requestedView: WarehouseCalendarView =
      viewParam === 'day' || viewParam === 'weekly' || viewParam === 'monthly' || viewParam === 'list'
        ? viewParam
        : 'weekly';
    setSelectedDate(
      requestedPlanningMode === 'personnel' && requestedPersonnelView === 'day'
        ? parsed
        : requestedView === 'day'
        ? parsed
        : requestedView === 'monthly'
          ? startOfMonth(parsed)
          : startOfWeek(parsed, { weekStartsOn: 1 }),
    );
    setMonthlyDate(startOfMonth(parsed));
    setViewMode(requestedView);
  }, [searchParams]);

  const dataView =
    planningMode === 'personnel'
      ? personnelViewMode === 'day' ? 'day' : 'week'
      : viewMode === 'day'
        ? 'day'
        : viewMode === 'monthly'
          ? 'month'
          : 'week';

  const {
    events: warehouseEvents,
    loading: warehouseLoading,
    error: warehouseError,
    refetch: refreshWarehouseEvents,
  } = useWarehouseCalendarEvents({ currentDate: selectedDate, view: dataView, enabled: planningMode === 'calendar' });
  const { transportEvents, isLoading: transportLoading } = useTransportCalendarEvents(
    selectedDate,
    dataView,
    planningMode === 'calendar',
  );

  const filteredWarehouseEvents = useMemo(
    () =>
      warehouseEvents
        .filter((event) => eventTypeFilters.includes(normalizeWarehouseWorkEventType(event.event_type) as WarehouseEventTypeFilter))
        .map(warehouseEventToCalendarEvent),
    [eventTypeFilters, warehouseEvents],
  );

  // Personalläget har egen läsmodell — kortmetadata hämtas bara i kalenderläget.
  const calendarActive = planningMode === 'calendar';
  const bookingIds = useMemo(
    () =>
      !calendarActive ? [] : filteredWarehouseEvents
        .map((event) => event.bookingId)
        .filter((id): id is string => !!id),
    [calendarActive, filteredWarehouseEvents],
  );
  const eventIds = useMemo(
    () => (!calendarActive ? [] : filteredWarehouseEvents.map((event) => event.id).filter(Boolean)),
    [calendarActive, filteredWarehouseEvents],
  );
  const { data: packingStats } = useWarehousePackingStats(bookingIds);
  const { data: bookingTitles } = useWarehouseBookingTitles(bookingIds);
  const { data: eventCrew } = useWarehouseEventCrew(eventIds);

  const enrichedEvents = useMemo<CalendarEvent[]>(
    () =>
      filteredWarehouseEvents.map((event) => {
        const props = eventProps(event);
        const stat = event.bookingId ? packingStats?.get(event.bookingId) : undefined;
        const bookingTitle = event.bookingId ? bookingTitles?.get(event.bookingId) : undefined;
        const crew = eventCrew?.get(event.id);
        const shortNames = crew?.shortNames || [];
        const crewLabel =
          shortNames.length > 2
            ? shortNames.slice(0, 2).join(' · ') + ' · +' + (shortNames.length - 2)
            : shortNames.join(' · ') || undefined;
        return {
          ...event,
          extendedProps: {
            ...props,
            bookingTitle: bookingTitle || props.bookingTitle,
            packedLabel:
              stat?.unavailable ? 'Packstatus ej tillgänglig' : stat && stat.total > 0 ? stat.packed + ' / ' + stat.total + ' klara' : undefined,
            crewLabel,
            crewFullLabel: crew?.fullNames.join(', ') || undefined,
            crewCount: crew?.fullNames.length || 0,
          },
        };
      }),
    [bookingTitles, eventCrew, filteredWarehouseEvents, packingStats],
  );

  const allWork = useMemo(
    () => [...enrichedEvents, ...transportEvents],
    [enrichedEvents, transportEvents],
  );

  const updateUrl = (updates: Record<string, string | null>) => {
    const next = new URLSearchParams(searchParams);
    for (const [key, value] of Object.entries(updates)) {
      if (value === null) next.delete(key);
      else next.set(key, value);
    }
    setSearchParams(next);
  };

  const setDayInUrl = (date: Date) => {
    updateUrl({ date: format(date, 'yyyy-MM-dd'), view: 'day' });
  };

  const handleViewModeChange = (mode: WarehouseCalendarView) => {
    setViewMode(mode);
    if (mode === 'day') {
      setDayInUrl(selectedDate);
    } else {
      updateUrl({ date: format(selectedDate, 'yyyy-MM-dd'), view: mode });
    }
    if (mode === 'monthly') setMonthlyDate(startOfMonth(selectedDate));
  };

  const handleDayChange = (date: Date) => {
    setSelectedDate(date);
    setMonthlyDate(startOfMonth(date));
    setDayInUrl(date);
  };

  const handleMonthChange = (date: Date) => {
    const month = startOfMonth(date);
    setMonthlyDate(month);
    setSelectedDate(month);
  };

  const handleWeekChange = (date: Date) => {
    const week = startOfWeek(date, { weekStartsOn: 1 });
    setSelectedDate(week);
    setMonthlyDate(startOfMonth(week));
    updateUrl({ date: format(week, 'yyyy-MM-dd') });
  };

  const openDay = (date: Date) => {
    setViewMode('day');
    handleDayChange(date);
  };

  const handlePlanningModeChange = (mode: WarehousePlanningMode) => {
    setPlanningMode(mode);
    updateUrl({
      planning: mode === 'personnel' ? 'personnel' : null,
      personnelView: mode === 'personnel' ? personnelViewMode : null,
      date: format(selectedDate, 'yyyy-MM-dd'),
    });
  };

  const handlePersonnelViewModeChange = (mode: WarehouseCalendarView) => {
    const nextMode: WarehousePersonnelViewMode = mode === 'day' ? 'day' : 'weekly';
    const nextDate = nextMode === 'weekly'
      ? startOfWeek(selectedDate, { weekStartsOn: 1 })
      : selectedDate;
    setPersonnelViewMode(nextMode);
    setSelectedDate(nextDate);
    updateUrl({
      planning: 'personnel',
      personnelView: nextMode,
      date: format(nextDate, 'yyyy-MM-dd'),
    });
  };

  return (
    <TooltipProvider>
      <div className="warehouse-planning-page flex h-screen flex-col overflow-hidden bg-card">
        <div className="flex flex-wrap items-center border-b border-border/50 bg-card">
          <div className="flex-1">
            {(planningMode === 'calendar' && viewMode === 'day') ||
            (planningMode === 'personnel' && personnelViewMode === 'day') ? (
              <WarehouseDayNavigationHeader
                date={selectedDate}
                onDateChange={handleDayChange}
                viewMode={planningMode === 'personnel' ? personnelViewMode : viewMode}
                onViewModeChange={
                  planningMode === 'personnel' ? handlePersonnelViewModeChange : handleViewModeChange
                }
                viewOptions={planningMode === 'personnel' ? PERSONNEL_VIEW_OPTIONS : undefined}
              />
            ) : (
              <WeekNavigation
                currentWeekStart={selectedDate}
                setCurrentWeekStart={handleWeekChange}
                viewMode={planningMode === 'calendar' ? viewMode : personnelViewMode}
                onViewModeChange={
                  planningMode === 'calendar' ? handleViewModeChange : handlePersonnelViewModeChange
                }
                viewOptions={planningMode === 'personnel' ? PERSONNEL_VIEW_OPTIONS : undefined}
                currentMonth={monthlyDate}
                onMonthChange={handleMonthChange}
                variant="warehouse"
              />
            )}
          </div>
          {planningMode === 'calendar' && (
            <div className="pr-4">
              <WarehouseEventFilter
                activeFilters={eventTypeFilters}
                onFilterChange={setEventTypeFilters}
              />
            </div>
          )}
        </div>

        <div className="shrink-0 border-b border-border/50 bg-card px-4 py-4 sm:px-6">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-warehouse/10 text-warehouse-dark"><CalendarDays className="h-5 w-5" /></span><h1 className="text-xl font-semibold tracking-tight">Lagerplanering</h1>
            <span className="text-xs text-muted-foreground">
              Jobb, tider och bemanning — samlat på ett ställe.
            </span>
            <div className="ml-auto flex items-center gap-1 rounded-xl bg-warehouse/5 p-1">
              {(['calendar', 'personnel'] as WarehousePlanningMode[]).map((mode) => (
                <button
                  key={mode}
                  aria-pressed={planningMode === mode}
                  type="button"
                  onClick={() => handlePlanningModeChange(mode)}
                  className={
                    'flex h-10 items-center gap-2 rounded-lg px-4 text-sm font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-warehouse ' +
                    (planningMode === mode
                      ? 'bg-warehouse text-white shadow-sm'
                      : 'text-muted-foreground hover:text-foreground')
                  }
                >
                  {mode === 'calendar' ? <CalendarDays className="h-4 w-4" /> : <UsersRound className="h-4 w-4" />}{mode === 'calendar' ? 'Jobb' : 'Personal'}
                </button>
              ))}
            </div>
          </div>
        </div>

        {warehouseError && <div role="alert" className="mx-2 mb-2 rounded-lg border border-destructive p-3 text-sm">Kunde inte uppdatera lagerplaneringen. Visade uppgifter kan vara inaktuella. <button className="underline font-semibold" onClick={() => void refreshWarehouseEvents()}>Försök igen</button></div>}
        <main className="flex min-h-0 flex-1 flex-col bg-warehouse/[0.025] p-3 sm:p-5">
          {planningMode === 'personnel' ? (
            <WarehousePersonnelView currentDate={selectedDate} viewMode={personnelViewMode} />
          ) : (
            <WarehouseWorkCalendar
              events={allWork}
              currentDate={selectedDate}
              viewMode={viewMode}
              isLoading={warehouseLoading || transportLoading}
              onRefresh={refreshWarehouseEvents}
              onOpenBooking={(bookingId) => navigate('/warehouse/bookings/' + bookingId)}
              onOpenEvent={(event) => {
                if (event.extendedProps?.isTransport) {
                  if (event.bookingId) navigate('/warehouse/bookings/' + event.bookingId);
                  return;
                }
                setJobTarget({ warehouseEventId: event.id, bookingId: event.bookingId, title: event.title });
              }}
              onOpenDay={openDay}
            />
          )}
        </main>
        <WarehouseJobSheet target={jobTarget} open={!!jobTarget} onOpenChange={(open) => !open && setJobTarget(null)} onSaved={() => void refreshWarehouseEvents()} />
      </div>
    </TooltipProvider>
  );
};

export default WarehouseCalendarPage;
