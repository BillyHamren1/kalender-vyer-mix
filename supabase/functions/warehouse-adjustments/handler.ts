import { ADJUSTMENT_SCHEMA, assertAdjustmentProjection, assertAdjustmentSource, parseAdjustmentCommand } from '../_shared/warehouseAdjustments.ts';
import { hmacSha256Hex } from '../_shared/timeWmsProjection.ts';

export interface AdjustmentBridgeDeps {
  authorize: (request: Request) => Promise<{ organizationId: string; userId: string; label: string }>;
  readSource: (bookingId: string, organizationId: string) => Promise<unknown>;
  hmacSecret: string; fetchImpl?: typeof fetch; now?: () => Date; nonce?: () => string;
}
const headers = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'authorization,x-client-info,apikey,content-type',
  'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers });
export function createAdjustmentBridge(deps: AdjustmentBridgeDeps) {
  return async (request: Request) => {
    if (request.method === 'OPTIONS') return new Response(null, { headers });
    if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);
    try {
      const actor = await deps.authorize(request);
      const body = await request.json();
      const action = body?.action;
      if (!['projection', 'command'].includes(action) || typeof body.bookingId !== 'string' ||
          !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(body.bookingId))
        return json({ error: 'invalid_request' }, 400);
      const command = action === 'command' ? parseAdjustmentCommand(body) : null;
      if (body.operationId !== undefined && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(body.operationId))
        return json({ error: 'invalid_request' }, 400);
      const source = assertAdjustmentSource(await deps.readSource(body.bookingId, actor.organizationId), body.bookingId, actor.organizationId);
      if (command && (!source.eligibility.eligible || source.eligibility.basis !== 'final_invoice'))
        return json({ error: 'not_eligible', message: 'Bokningen är inte verifierat slutfakturerad.' }, 403);
      if (command && command.expectedSourceVersion !== source.eligibility.sourceVersion)
        return json({ error: 'stale_source_version', message: 'Bokningen har ändrats. Läs om ordern före en ny justering.' }, 409);
      if (!deps.hmacSecret) return json({ error: 'wms_not_configured' }, 503);
      const scope = { organizationId: actor.organizationId, bookingId: body.bookingId, reservationId: source.reservationId };
      const ownerBody = { ...(command ?? {}), schema: ADJUSTMENT_SCHEMA, ...scope,
        actor: { userId: actor.userId, label: actor.label }, eligibility: source.eligibility,
        ...(action === 'projection' && body.operationId ? { operationId: body.operationId } : {}) };
      const raw = JSON.stringify(ownerBody);
      const timestamp = (deps.now?.() ?? new Date()).toISOString();
      const nonce = (deps.nonce?.() ?? crypto.randomUUID()).replace(/-/g, '');
      const signature = await hmacSha256Hex(deps.hmacSecret, `time-wms-caller.v1:planning:${timestamp}.${nonce}.${raw}`);
      const response = await (deps.fetchImpl ?? fetch)(`https://pnvvnvywphfvmwdmqqzs.supabase.co/functions/v1/warehouse-adjustments/${action}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'x-time-caller': 'planning',
          'x-time-timestamp': timestamp, 'x-time-nonce': nonce, 'x-time-signature': signature },
        body: raw, signal: AbortSignal.timeout(25000),
      });
      const result = await response.json();
      if (!response.ok) return json({ error: typeof result?.error === 'string' ? result.error : 'wms_unavailable' }, response.status);
      if (action === 'projection') {
        if (body.operationId && (!Object.prototype.hasOwnProperty.call(result, 'operationReceipt') ||
            (result.operationReceipt !== null && result.operationReceipt?.operationId !== body.operationId)))
          return json({ error: 'operation_receipt_unavailable' }, 502);
        return json({ projection: assertAdjustmentProjection(result, scope), eligibility: source.eligibility });
      }
      if (result?.ok !== true || result.bookingId !== scope.bookingId || result.reservationId !== scope.reservationId ||
          result.operationId !== command!.operationId || !Number.isSafeInteger(result.revision))
        return json({ error: 'uncertain_outcome', message: 'Kunde inte verifiera svaret. Läs om ordern eller återförsök samma justering.' }, 502);
      return json({ ...result, projectionPending: true });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'internal_error';
      const status = message === 'unauthorized' ? 401 : message === 'forbidden' ? 403 :
        ['invalid_request', 'duplicate_line'].includes(message) ? 400 : 502;
      return json({ error: status < 500 ? message : 'adjustment_unavailable',
        message: status >= 500 ? 'Kunde inte verifiera lagerjusteringen. Försök läsa om ordern.' : undefined }, status);
    }
  };
}
