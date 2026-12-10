import WarehouseAdjustmentDialog from "@/components/packing/WarehouseAdjustmentDialog";
import { BookingCostsPanel, BookingCostsHeading } from "@/components/project/BookingCostsPanel";
import { useState, useEffect, useRef, useCallback } from "react";
import { useParams, useNavigate, Link } from "react-router-dom";
import { ArrowLeft, Calendar as CalendarIcon, Package, ClipboardList, RefreshCw, CheckSquare, Layers, Scissors, LayoutList, History, ExternalLink, MoreHorizontal, CheckCircle2, AlertCircle } from "lucide-react";
import { PackingHistoryDialog } from "@/components/packing/PackingHistoryDialog";
import { Calendar } from "@/components/ui/calendar";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Button } from "@/components/ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Badge } from "@/components/ui/badge";
import { PACKING_STATUS_LABELS, PACKING_STATUS_COLORS } from "@/types/packing";
import ManualPackingChecklist from "@/components/packing/ManualPackingChecklist";
import PackingFiles from "@/components/packing/PackingFiles";
import PackingComments from "@/components/packing/PackingComments";
import PackingProjectOverview from "@/components/packing/PackingProjectOverview";
import MultiBookingScheduleCard from "@/components/packing/MultiBookingScheduleCard";
import PackingChangeRequestsPanel from "@/components/packing/PackingChangeRequestsPanel";
import BookingDateChangeNotices from "@/components/warehouse/BookingDateChangeNotices";


import DesktopChecklistView from "@/components/packing/DesktopChecklistView";
import BookingInfoExpanded from "@/components/project/BookingInfoExpanded";
import { ProductsList } from "@/components/booking/ProductsList";
import { usePackingDetail } from "@/hooks/usePackingDetail";
import { usePackingList } from "@/hooks/usePackingList";
import { fetchPackingProducts } from "@/services/packingService";
import { syncBookingToPacking } from "@/services/booking/bookingPackingSyncService";
import { refreshPackingFromWms, type PackingWmsRefreshResult } from "@/services/packingWmsRefreshService";
import { repairPackingItemsDesktop } from "@/services/desktopPackingService";
import { BookingProduct } from "@/types/booking";
import { supabase } from "@/integrations/supabase/client";
import { format } from "date-fns";
import { sv } from "date-fns/locale";
import { toast } from "sonner";

const tabTriggerClass =
  "px-6 py-2.5 rounded-lg text-sm font-medium text-muted-foreground transition-all data-[state=active]:bg-primary data-[state=active]:text-primary-foreground data-[state=active]:shadow-sm hover:text-foreground";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";

interface ProductChanges {
  added: string[];
  removed: string[];
  updated: string[];
}

const PackingDetail = () => {
  const { packingId } = useParams<{ packingId: string }>();
  const navigate = useNavigate();
  const [activeTab, setActiveTab] = useState<string | undefined>(undefined);
  const [products, setProducts] = useState<BookingProduct[]>([]);
  const [showHistory, setShowHistory] = useState(false);
  const [isLoadingProducts, setIsLoadingProducts] = useState(false);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [isRefreshingFromWms, setIsRefreshingFromWms] = useState(false);
  const [wmsRefreshResult, setWmsRefreshResult] = useState<PackingWmsRefreshResult | null>(null);
  const [wmsRefreshError, setWmsRefreshError] = useState<string | null>(null);
  const [isRepairingPackingList, setIsRepairingPackingList] = useState(false);
  const [isSplitting, setIsSplitting] = useState(false);
  const previousProductsRef = useRef<BookingProduct[]>([]);
  const loadRequestIdRef = useRef(0);
  const lastNotifiedSignatureRef = useRef<string | null>(null);

  const {
    packing,
    comments,
    files,
    bookingAttachments,
    isLoading,
    
    addComment,
    uploadFile,
    deleteFile,
    isUploadingFile,
    updatePackingDates,
    refetchAll
  } = usePackingDetail(packingId || '');

  const {
    isMultiBooking,
    linkedBookingIds,
    integrity: packingIntegrity,
    integrityError: packingIntegrityError,
    refetchItems
  } = usePackingList(packingId || '');

  const makeProductsSignature = useCallback((list: BookingProduct[]) => {
    return list.map((p) => `${p.id}:${p.quantity}`).sort().join("|");
  }, []);

  const detectProductChanges = useCallback((oldProducts: BookingProduct[], newProducts: BookingProduct[]): ProductChanges | null => {
    if (oldProducts.length === 0) return null;
    const oldById = new Map(oldProducts.map((p) => [p.id, p]));
    const newById = new Map(newProducts.map((p) => [p.id, p]));
    const added: string[] = [], removed: string[] = [], updated: string[] = [];
    for (const [id, p] of newById.entries()) {
      const old = oldById.get(id);
      if (!old) added.push(p.name);
      else if (old.quantity !== p.quantity) updated.push(`${p.name}: ${old.quantity} → ${p.quantity}`);
    }
    for (const [id, p] of oldById.entries()) {
      if (!newById.has(id)) removed.push(p.name);
    }
    if (added.length === 0 && removed.length === 0 && updated.length === 0) return null;
    return { added, removed, updated };
  }, []);

  const loadProducts = useCallback(async (showChanges = false) => {
    if (!packing?.booking_id) return;
    const requestId = ++loadRequestIdRef.current;
    setIsLoadingProducts(true);
    try {
      // For multi-booking, load products from all linked bookings
      const bookingIdsToLoad = isMultiBooking && linkedBookingIds.length > 0
        ? linkedBookingIds
        : [packing.booking_id];

      const allProducts: BookingProduct[] = [];
      for (const bId of bookingIdsToLoad) {
        const productsData = await fetchPackingProducts(bId);
        allProducts.push(...productsData);
      }

      if (requestId !== loadRequestIdRef.current) return;
      if (showChanges && previousProductsRef.current.length > 0) {
        const changes = detectProductChanges(previousProductsRef.current, allProducts);
        const newSignature = makeProductsSignature(allProducts);
        if (changes && newSignature !== lastNotifiedSignatureRef.current) {
          lastNotifiedSignatureRef.current = newSignature;
          toast.warning('Bokningen har ändrats. Packlistan ändras inte automatiskt – kontrollera avvikelsen innan fortsatt arbete.', { duration: 7000 });
          refetchItems();
        }
      }
      previousProductsRef.current = allProducts;
      setProducts(allProducts);
    } catch (error) {
      console.error("Error loading products:", error);
    } finally {
      if (requestId === loadRequestIdRef.current) setIsLoadingProducts(false);
    }
  }, [detectProductChanges, makeProductsSignature, packing?.booking_id, refetchItems, isMultiBooking, linkedBookingIds]);

  useEffect(() => { loadProducts(false); }, [packing?.booking_id, linkedBookingIds.length]);

  const handleRefresh = async () => {
    setIsRefreshing(true);
    try {
      await Promise.all([refetchAll(), refetchItems()]);
      await loadProducts(true);
      toast.success("Data uppdaterad");
    } catch (error) {
      toast.error("Kunde inte uppdatera data");
    } finally { setIsRefreshing(false); }
  };

  const handleRefreshFromWms = async () => {
    if (!packing) return;

    const bookingIds = isMultiBooking
      ? linkedBookingIds
      : packing.booking_id
        ? [packing.booking_id]
        : [];

    setIsRefreshingFromWms(true);
    setWmsRefreshError(null);
    try {
      const result = await refreshPackingFromWms(packing.id, bookingIds);
      await Promise.all([refetchAll(), refetchItems()]);
      await loadProducts(false);
      setWmsRefreshResult(result);

      const statusText = packing.status === 'planning' || packing.status === 'in_progress'
        ? `${result.packingRowCount} packrader verifierade`
        : `${result.packingRowCount} WMS-rader verifierade; packlistan är låst i status ${PACKING_STATUS_LABELS[packing.status] || packing.status}`;
      toast.success(`WMS-synken gick igenom – ${statusText}.`);
    } catch (error) {
      console.error('[PackingDetail] WMS refresh failed', error);
      const message = error instanceof Error ? error.message : 'Okänt serverfel';
      setWmsRefreshResult(null);
      setWmsRefreshError(message);
      toast.error(`WMS-synken misslyckades: ${message}`);
    } finally {
      setIsRefreshingFromWms(false);
    }
  };

  const handleRepairPackingList = async () => {
    if (!packing || packing.status !== 'planning') {
      toast.error('Packlistan är låst när packningen har lämnat planeringsläget.');
      return;
    }

    const bookingIds = isMultiBooking
      ? linkedBookingIds
      : packing.booking_id
        ? [packing.booking_id]
        : [];
    if (bookingIds.length === 0) {
      toast.error('Ingen bokning är kopplad till packlistan.');
      return;
    }

    setIsRepairingPackingList(true);
    try {
      if (!isMultiBooking) {
        const result = await repairPackingItemsDesktop(packing.id);
        await Promise.all([refetchAll(), refetchItems()]);
        await loadProducts(false);
        toast.success(
          result.inserted > 0
            ? `Packlistan skapades med ${result.inserted} saknade rader.`
            : `Packlistan är komplett med ${result.total} rader.`,
        );
        return;
      }

      const { data: bookingSources, error } = await supabase
        .from('bookings')
        .select('id, organization_id')
        .in('id', bookingIds);
      if (error) throw error;
      if (!bookingSources || bookingSources.length !== bookingIds.length) {
        throw new Error('Alla bokningskällor kunde inte verifieras.');
      }

      for (const source of bookingSources) {
        await syncBookingToPacking(source.id, source.organization_id, {
          throwOnError: true,
          targetPackingId: packing.id,
        });
      }

      await Promise.all([refetchAll(), refetchItems()]);
      await loadProducts(false);
      toast.success('Packlistan är uppdaterad från aktuell bokning. Kontrollera integritetsstatus innan användning.');
    } catch (error) {
      console.error('[PackingDetail] Repair packing list failed', error);
      const message = error instanceof Error ? error.message : 'Okänt serverfel';
      toast.error(`Packlistan kunde inte uppdateras säkert: ${message}`);
    } finally {
      setIsRepairingPackingList(false);
    }
  };

  useEffect(() => {
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible' && packingId) {
        refetchAll();
        refetchItems();
        loadProducts(true);
      }
    };
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => document.removeEventListener('visibilitychange', handleVisibilityChange);
  }, [packingId, refetchAll, refetchItems, loadProducts]);

  const handleSplitPacking = async () => {
    if (!packing || !isMultiBooking || linkedBookingIds.length === 0) return;
    setIsSplitting(true);
    try {
      // Create individual packings per booking
      for (const bookingId of linkedBookingIds) {
        const { data: bookingData } = await supabase
          .from('bookings')
          .select('client, eventdate, deliveryaddress, organization_id')
          .eq('id', bookingId)
          .maybeSingle();

        if (!bookingData) continue;

        const dateStr = bookingData.eventdate
          ? format(new Date(bookingData.eventdate), 'd MMMM yyyy', { locale: sv })
          : '';
        const packingName = `${bookingData.client}${dateStr ? ` - ${dateStr}` : ''}`;

        const { error } = await supabase
          .from('packing_projects')
          .insert({
            name: packingName,
            booking_id: bookingId,
            client_name: bookingData.client,
            delivery_address: bookingData.deliveryaddress,
            status: 'planning',
            organization_id: bookingData.organization_id,
          });

        if (!error) {
          syncBookingToPacking(bookingId, bookingData.organization_id);
        }
      }

      // Delete the combined packing project (cascade deletes items + links)
      await supabase.from('packing_projects').delete().eq('id', packing.id);

      toast.success(`Packlistan splittad till ${linkedBookingIds.length} separata packlistor`);
      navigate('/warehouse/packing');
    } catch (err) {
      console.error('Error splitting packing:', err);
      toast.error('Kunde inte splitta packlistan');
    } finally {
      setIsSplitting(false);
    }
  };

  if (isLoading) {
    return (
      <div className="h-full overflow-y-auto" style={{ background: 'var(--gradient-page)' }}>
        <div className="container mx-auto px-4 sm:px-6 lg:px-8 py-8 max-w-[1600px]">
          <div className="animate-pulse space-y-4">
            <div className="h-20 bg-card rounded-2xl border border-border/40" />
            <div className="h-32 bg-card rounded-2xl border border-border/40" />
          </div>
        </div>
      </div>
    );
  }

  if (!packing) {
    return (
      <div className="h-full overflow-y-auto" style={{ background: 'var(--gradient-page)' }}>
        <div className="container mx-auto px-4 sm:px-6 lg:px-8 py-8 max-w-[1600px] text-center">
          <div className="rounded-2xl bg-card border border-border/40 shadow-2xl p-12">
            <h2 className="text-xl font-semibold text-[hsl(var(--heading))] mb-4">Packningen hittades inte</h2>
            <Button onClick={() => navigate(-1)} variant="outline" className="border-border/60">
              <ArrowLeft className="h-4 w-4 mr-2" />
              Tillbaka
            </Button>
          </div>
        </div>
      </div>
    );
  }

  const booking = packing.booking;
  const isLargeProject = !!packing.large_project_id;
  const defaultTab = (booking || isMultiBooking) ? 'packlist' : isLargeProject ? 'overview' : 'checklist';

  return (
    <div className="h-full overflow-y-auto" style={{ background: 'var(--gradient-page)' }}>
      <div className="relative">
        <div className="absolute inset-0 bg-[radial-gradient(ellipse_80%_50%_at_50%_-20%,hsl(184_60%_38%/0.04),transparent)]" />

        <div className="relative container mx-auto px-4 sm:px-6 lg:px-8 py-6 max-w-[1600px]">
          {packingId && <BookingDateChangeNotices packingId={packingId} />}
          {packingId && <PackingChangeRequestsPanel packingId={packingId} />}
          {/* Header */}

          <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4 mb-6 p-7 rounded-2xl bg-card border border-border/40 shadow-2xl">
            <div className="flex items-center gap-4">
              <Button variant="ghost" size="icon" onClick={() => navigate(-1)} className="hover:bg-accent/50">
                <ArrowLeft className="h-5 w-5" />
              </Button>
              <div
                className="w-12 h-12 rounded-xl flex items-center justify-center shadow-lg shadow-warehouse/15"
                style={{ background: 'linear-gradient(135deg, hsl(38 92% 55%) 0%, hsl(32 95% 40%) 100%)' }}
              >
                <Package className="h-6 w-6 text-white" />
              </div>
              <div>
                <div className="flex items-center gap-2 flex-wrap">
                  {booking?.booking_number && !isLargeProject && (
                    <span className="text-sm font-mono font-bold text-primary bg-primary/10 px-2 py-0.5 rounded">
                      #{booking.booking_number}
                    </span>
                  )}
                  <h1 className="text-2xl font-bold tracking-tight text-[hsl(var(--heading))]">{packing.name}</h1>
                  {isLargeProject && (
                    <Badge variant="outline" className="text-xs gap-1">
                      <Layers className="h-3 w-3" />
                      Stort projekt
                    </Badge>
                  )}
                </div>
                {booking && !isLargeProject && (
                  <p className="text-muted-foreground text-[0.925rem]">
                    {booking.client}
                    {booking.eventdate && (
                      <> · {new Date(booking.eventdate).toLocaleDateString('sv-SE', { day: 'numeric', month: 'long', year: 'numeric' })}</>
                    )}
                  </p>
                )}
                {isMultiBooking && (
                  <p className="text-muted-foreground text-[0.925rem]">
                    {linkedBookingIds.length} bokningar samlade — bokningsnummer visas per grupp i listan
                  </p>
                )}
              </div>
            </div>
            <div className="flex items-center gap-2 flex-wrap">
              <span className={`inline-flex items-center px-3 py-1.5 rounded-full text-xs font-semibold ${PACKING_STATUS_COLORS[packing.status] || 'bg-muted text-muted-foreground'}`}>
                {PACKING_STATUS_LABELS[packing.status] || packing.status}
              </span>
              {(packing.booking_id || linkedBookingIds.length > 0) && (
                <Button onClick={() => void handleRefreshFromWms()} disabled={isRefreshingFromWms}>
                  <RefreshCw className={`h-4 w-4 mr-2 ${isRefreshingFromWms ? 'animate-spin' : ''}`} />
                  {isRefreshingFromWms ? 'Uppdaterar från WMS…' : 'Uppdatera från WMS'}
                </Button>
              )}
              <details className="relative">
                <summary className="list-none cursor-pointer inline-flex h-9 items-center justify-center rounded-md border border-input bg-background px-3 text-sm font-medium shadow-sm hover:bg-accent hover:text-accent-foreground">
                  <MoreHorizontal className="h-4 w-4 mr-1.5" />
                  Mer
                </summary>
                <div className="absolute right-0 z-30 mt-2 w-72 rounded-xl border border-border bg-popover p-2 shadow-xl space-y-1">
                  <Button variant="ghost" size="sm" onClick={() => setShowHistory(true)} className="w-full justify-start">
                    <History className="h-4 w-4 mr-2" /> Historik
                  </Button>
                  {booking?.id && !isLargeProject && (
                    <Button variant="ghost" size="sm" onClick={() => navigate(`/warehouse/bookings/${booking.id}`)} className="w-full justify-start">
                      <ExternalLink className="h-4 w-4 mr-2" /> Bokningsinfo för lager
                    </Button>
                  )}
                  <Button variant="ghost" size="sm" onClick={handleRefresh} disabled={isRefreshing} className="w-full justify-start">
                    <RefreshCw className={`h-4 w-4 mr-2 ${isRefreshing ? 'animate-spin' : ''}`} /> Ladda om sidan
                  </Button>
                  {packing.status === 'planning' && packingIntegrity?.sourceAvailable && !packingIntegrity.isExactMatch && (
                    <AlertDialog>
                      <AlertDialogTrigger asChild>
                        <Button variant="ghost" size="sm" disabled={isRepairingPackingList} className="w-full justify-start text-amber-800 dark:text-amber-300">
                          <RefreshCw className={`h-4 w-4 mr-2 ${isRepairingPackingList ? 'animate-spin' : ''}`} /> Synka packlista från bokning
                        </Button>
                      </AlertDialogTrigger>
                      <AlertDialogContent>
                        <AlertDialogHeader>
                          <AlertDialogTitle>Uppdatera den operativa packlistan?</AlertDialogTitle>
                          <AlertDialogDescription>
                            Detta gäller endast denna packlista och är bara tillåtet medan status är Planering. Packrader kan läggas till, få nytt antal eller tas bort för att exakt spegla aktuell bokning. När packningen har startat låses snapshoten.
                          </AlertDialogDescription>
                        </AlertDialogHeader>
                        <AlertDialogFooter>
                          <AlertDialogCancel>Avbryt</AlertDialogCancel>
                          <AlertDialogAction onClick={() => void handleRepairPackingList()}>Uppdatera denna packlista</AlertDialogAction>
                        </AlertDialogFooter>
                      </AlertDialogContent>
                    </AlertDialog>
                  )}
                  {isMultiBooking && (
                    <AlertDialog>
                      <AlertDialogTrigger asChild>
                        <Button variant="ghost" size="sm" className="w-full justify-start">
                          <Scissors className="h-4 w-4 mr-2" /> Splitta packlista
                        </Button>
                      </AlertDialogTrigger>
                      <AlertDialogContent>
                        <AlertDialogHeader>
                          <AlertDialogTitle>Splitta till separata packlistor?</AlertDialogTitle>
                          <AlertDialogDescription>
                            Detta skapar {linkedBookingIds.length} separata packlistor (en per bokning) och tar bort den samlade packlistan. Packstatus nollställs.
                          </AlertDialogDescription>
                        </AlertDialogHeader>
                        <AlertDialogFooter>
                          <AlertDialogCancel>Avbryt</AlertDialogCancel>
                          <AlertDialogAction onClick={handleSplitPacking} disabled={isSplitting}>
                            {isSplitting ? 'Splittar...' : 'Splitta'}
                          </AlertDialogAction>
                        </AlertDialogFooter>
                      </AlertDialogContent>
                    </AlertDialog>
                  )}
                </div>
              </details>
              {wmsRefreshResult && !wmsRefreshError && (
                <div className="basis-full flex items-center justify-end gap-1.5 text-xs font-medium text-emerald-700 dark:text-emerald-300" role="status">
                  <CheckCircle2 className="h-4 w-4" />
                  WMS verifierat {new Date(wmsRefreshResult.completedAt).toLocaleTimeString('sv-SE', { hour: '2-digit', minute: '2-digit', second: '2-digit' })}
                  {' · '}{wmsRefreshResult.productCount} produkter · {wmsRefreshResult.packingRowCount} packrader
                  {wmsRefreshResult.changedRowCount > 0 ? ` · ${wmsRefreshResult.changedRowCount} ändringar` : ' · redan aktuell'}
                </div>
              )}
              {wmsRefreshError && (
                <div className="basis-full flex items-center justify-end gap-1.5 text-xs font-medium text-destructive" role="alert">
                  <AlertCircle className="h-4 w-4" />
                  WMS kunde inte verifieras: {wmsRefreshError}
                </div>
              )}
            </div>
          </div>

          <Tabs value={activeTab || defaultTab} onValueChange={setActiveTab} className="space-y-4">
            <div className="overflow-x-auto">
              <TabsList className="h-auto p-1.5 bg-muted/50 rounded-xl border border-border/40 gap-1 w-full justify-start">
                {isLargeProject && (
                  <TabsTrigger value="overview" className={tabTriggerClass}>
                    <LayoutList className="h-3.5 w-3.5 mr-1.5" />
                    Översikt
                  </TabsTrigger>
                )}
                {(booking || isMultiBooking) && (
                  <>
                    <TabsTrigger value="packlist" className={tabTriggerClass}>
                      <ClipboardList className="h-3.5 w-3.5 mr-1.5" />
                      Packlista
                    </TabsTrigger>
                    <TabsTrigger value="products" className={tabTriggerClass}>
                      <Package className="h-3.5 w-3.5 mr-1.5" />
                      Produkter ({products.length})
                    </TabsTrigger>
                  </>
                )}
                <TabsTrigger value="checklist" className={tabTriggerClass}>
                  <CheckSquare className="h-3.5 w-3.5 mr-1.5" />
                  Lageruppgifter
                </TabsTrigger>
                {(packing.booking_id || linkedBookingIds.length > 0) && <TabsTrigger value="costs" className={tabTriggerClass}>Kostnader</TabsTrigger>}
                <TabsTrigger value="files" className={tabTriggerClass}>Filer ({files.length})</TabsTrigger>
                <TabsTrigger value="comments" className={tabTriggerClass}>Kommentarer ({comments.length})</TabsTrigger>
              </TabsList>
            </div>

          {(() => {
            const currentTab = activeTab || defaultTab;
            const showBookingInfo = currentTab === 'overview' || currentTab === 'checklist';
            if (!showBookingInfo) return null;
            return (
              <>
                {/* Booking info / event overview */}
                {booking && !isLargeProject && !isMultiBooking && (
                  <BookingInfoExpanded
                    booking={booking}
                    bookingAttachments={bookingAttachments}
                    onBookingUpdated={() => refetchAll()}
                    packingStartDate={packing.start_date}
                    packingEndDate={packing.end_date}
                    onPackingDateChange={updatePackingDates}
                  />
                )}

                {isMultiBooking && (
                  <MultiBookingScheduleCard
                    linkedBookingIds={linkedBookingIds}
                    packingStartDate={packing.start_date}
                    packingEndDate={packing.end_date}
                    onPackingDateChange={updatePackingDates}
                    onBookingUpdated={() => refetchAll()}
                  />
                )}

                {/* Packing dates for large projects without linked bookings */}
                {!booking && !isMultiBooking && (
                  <div className="mb-4">
                    <div className="rounded-2xl border border-border/40 shadow-2xl bg-card p-5">
                      <div className="flex items-center gap-2 mb-3">
                        <div
                          className="w-7 h-7 rounded-lg flex items-center justify-center"
                          style={{ background: 'linear-gradient(135deg, hsl(38 92% 55%) 0%, hsl(32 95% 40%) 100%)' }}
                        >
                          <Package className="h-4 w-4 text-white" />
                        </div>
                        <span className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">Packdatum</span>
                      </div>
                      <div className="flex items-center gap-x-6 gap-y-2 text-sm">
                        <Popover>
                          <PopoverTrigger asChild>
                            <Button variant="outline" size="sm" className="h-7 text-xs gap-1.5">
                              <CalendarIcon className="h-3.5 w-3.5" />
                              {packing.start_date ? format(new Date(packing.start_date), 'd MMM yyyy', { locale: sv }) : 'Startdatum'}
                            </Button>
                          </PopoverTrigger>
                          <PopoverContent className="w-auto p-0" align="start">
                            <Calendar
                              mode="single"
                              selected={packing.start_date ? new Date(packing.start_date) : undefined}
                              onSelect={(date) => updatePackingDates({ start_date: date ? format(date, 'yyyy-MM-dd') : null })}
                              className="p-3 pointer-events-auto"
                            />
                          </PopoverContent>
                        </Popover>
                        <span className="text-muted-foreground">→</span>
                        <Popover>
                          <PopoverTrigger asChild>
                            <Button variant="outline" size="sm" className="h-7 text-xs gap-1.5">
                              <CalendarIcon className="h-3.5 w-3.5" />
                              {packing.end_date ? format(new Date(packing.end_date), 'd MMM yyyy', { locale: sv }) : 'Slutdatum'}
                            </Button>
                          </PopoverTrigger>
                          <PopoverContent className="w-auto p-0" align="start">
                            <Calendar
                              mode="single"
                              selected={packing.end_date ? new Date(packing.end_date) : undefined}
                              onSelect={(date) => updatePackingDates({ end_date: date ? format(date, 'yyyy-MM-dd') : null })}
                              className="p-3 pointer-events-auto"
                            />
                          </PopoverContent>
                        </Popover>
                      </div>
                    </div>
                  </div>
                )}
              </>
            );
          })()}



          <div className="rounded-2xl bg-card border border-border/40 shadow-2xl p-7">

              {isLargeProject && (
                <TabsContent value="overview">
                  <div className="rounded-xl border border-border/30 bg-background/60 backdrop-blur-sm p-5">
                    <PackingProjectOverview
                      packingId={packingId || ''}
                      largeProjectId={packing.large_project_id || ''}
                      onSyncComplete={() => {
                        refetchAll();
                        refetchItems();
                        loadProducts(false);
                      }}
                      onNavigateToChecklist={() => setActiveTab('packlist')}
                    />
                  </div>
                </TabsContent>
              )}

              <TabsContent value="checklist">
                <div className="rounded-xl border border-border/30 bg-background/60 backdrop-blur-sm p-5">
                  <h3 className="font-semibold text-lg text-[hsl(var(--heading))] mb-1">Lageruppgifter</h3>
                  <p className="text-sm text-muted-foreground mb-4">Praktiska uppgifter runt packningen. Materialet som ska med finns alltid under Packlista.</p>
                  <ManualPackingChecklist
                    packingId={packingId || ''}
                    packingName={packing.name}
                    bookingNumber={booking?.booking_number || null}
                    client={booking?.client || null}
                  />
                </div>
              </TabsContent>

              {(booking || isMultiBooking) && (
                <>
                  <TabsContent value="packlist">
                    <div className="mb-3 flex justify-end"><WarehouseAdjustmentDialog
                      key={packingId}
                      packingId={packingId || ""}
                      bookingIds={[...new Set([packing.booking_id, ...linkedBookingIds].filter(Boolean))]}
                      onSaved={() => { refetchAll(); refetchItems(); loadProducts(false); }}
                    /></div>
                    <div className="rounded-xl border border-border/30 bg-background/60 backdrop-blur-sm p-5">
                      <DesktopChecklistView
                        packingId={packingId || ''}
                        packingName={packing.name}
                        integrity={packingIntegrity}
                        integrityError={packingIntegrityError}
                        onRefreshIntegrity={refetchItems}
                      />
                    </div>
                  </TabsContent>

                  <TabsContent value="products">
                    <div className="rounded-xl border border-border/30 bg-background/60 backdrop-blur-sm p-5">
                      <h3 className="font-semibold text-lg text-[hsl(var(--heading))] flex items-center gap-2 mb-4">
                        <Package className="h-5 w-5" />
                        Produkter från bokning
                      </h3>
                      {isLoadingProducts ? (
                        <div className="animate-pulse space-y-2">
                          <div className="h-8 bg-muted rounded-lg" />
                          <div className="h-8 bg-muted rounded-lg" />
                        </div>
                      ) : products.length > 0 ? (
                        <ProductsList products={products} showPricing={false} />
                      ) : (
                        <p className="text-muted-foreground text-center py-8 text-[0.925rem]">
                          Inga produkter kopplade till denna bokning
                        </p>
                      )}
                    </div>
                  </TabsContent>
                </>
              )}

              <TabsContent value="costs" className="space-y-6">
                {[...new Set([packing.booking_id, ...linkedBookingIds].filter(Boolean))].map(id => (
                  <section key={id}><BookingCostsHeading bookingId={id} /><BookingCostsPanel bookingId={id} /></section>
                ))}
              </TabsContent>

              <TabsContent value="files">
                <PackingFiles files={files} onUpload={uploadFile} onDelete={deleteFile} isUploading={isUploadingFile} />
              </TabsContent>

              <TabsContent value="comments">
                <PackingComments comments={comments} onAddComment={addComment} />
              </TabsContent>
            </div>
          </Tabs>
        </div>
      </div>

      {packingId && (
        <PackingHistoryDialog
          packingId={packingId}
          open={showHistory}
          onOpenChange={setShowHistory}
        />
      )}
    </div>
  );
};

export default PackingDetail;

