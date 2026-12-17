// Cal.com "BOOKING_CREATED" webhook -> GA4 Measurement Protocol.
//
// The Cal.com twin of functions/reclaim-webhook.js, for the move off Reclaim
// (Dec 2026). Both stay live until the cutover has been quiet for a week;
// reclaim-webhook.js is not touched.
//
// Click ids: each MM booking event type in Cal.com carries three HIDDEN booking
// questions with the identifiers `ga_cid`, `gclid` and `fbclid`. Cal.com fills
// a booking question from a URL param of the same name, and the "Booking
// attribution" script on the pages adds those params to every cal.com link and
// iframe. They come back in this webhook under payload.responses. Cal.com
// metadata params (`metadata[gclid]=...`) are read as a fallback.
//
// After booking, Cal.com must redirect to https://mechanicmarketing.co/thanks-for-booking
// so GTM still fires `booking_conversion` (set per event type in Cal.com).
//
// Requires in Cloudflare Pages → Settings → Environment variables → Production:
//   CAL_WEBHOOK_SECRET  the secret typed into the Cal.com webhook
//   GA4_API_SECRET      GA4 Admin → Data streams → Measurement Protocol API secrets
// Optional:
//   GA4_MP_DEBUG=1      send to GA4's validation endpoint and log its verdict
//
// Auth: Cal.com sends `x-cal-signature-256`, the lowercase hex HMAC-SHA256 of
// the raw body keyed on the secret. With no secret set it sends the literal
// `no-secret-provided`, which is refused.
//
// POST only. GET falls through to the static site (same as contact.js).

const GA4_MEASUREMENT_ID = 'G-DNK8STLEH3';

function hex(buf) {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function verifyCalSignature(rawBody, signatureHeader, secret) {
  const given = String(signatureHeader || '').trim().toLowerCase();
  if (!secret || !given || given === 'no-secret-provided') return false;
  if (!/^[0-9a-f]{64}$/.test(given)) return false;
  const key = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']
  );
  const expected = hex(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(rawBody)));
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ given.charCodeAt(i);
  return diff === 0;
}

// A booking answer by identifier: { label, value } object or a bare value.
function answer(p, key) {
  for (const src of [p && p.responses, p && p.userFieldsResponses, p && p.metadata]) {
    if (!src || typeof src !== 'object') continue;
    const v = src[key];
    const raw = v && typeof v === 'object' && 'value' in v ? v.value : v;
    if (typeof raw === 'string' && raw.trim()) return raw.trim();
  }
  return undefined;
}

export function attributionOf(payload) {
  return {
    ga_cid: answer(payload, 'ga_cid'),
    gclid: answer(payload, 'gclid'),
    fbclid: answer(payload, 'fbclid'),
  };
}

const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } });

export async function onRequestPost(context) {
  const { request, env } = context;
  const log = {};

  // Raw body once, before parsing: the signature is over these exact bytes.
  const rawBody = await request.text();
  const sig = request.headers.get('x-cal-signature-256') || '';
  log.verified = await verifyCalSignature(rawBody, sig, (env.CAL_WEBHOOK_SECRET || '').trim());
  if (!log.verified) {
    const reason = !(env.CAL_WEBHOOK_SECRET || '').trim() ? 'CAL_WEBHOOK_SECRET not set'
      : !sig ? 'missing signature' : sig === 'no-secret-provided' ? 'no-secret-provided' : 'bad signature';
    console.log('[cal-webhook]', JSON.stringify({ ...log, reason }));
    return json({ error: 'unauthorized' }, 401);
  }

  let body;
  try {
    body = JSON.parse(rawBody);
  } catch (e) {
    console.log('[cal-webhook]', JSON.stringify({ ...log, reason: 'invalid json' }));
    return json({ error: 'invalid json' }, 400);
  }

  log.event = String(body.triggerEvent || '');
  const p = body.payload || {};
  log.eventType = p.type || null;
  const attribution = attributionOf(p);
  // Which ids arrived, not their values.
  log.attribution = { ga_cid: !!attribution.ga_cid, gclid: !!attribution.gclid, fbclid: !!attribution.fbclid };

  // New bookings only, as reclaim-webhook.js. A reschedule is the same lead
  // and would double-count; cancels are a follow-up.
  if (log.event !== 'BOOKING_CREATED') {
    log.outcome = 'ignored (not BOOKING_CREATED)';
    console.log('[cal-webhook]', JSON.stringify(log));
    return json({ ok: true, ignored: true });
  }

  const hasCid = /^\d+\.\d+$/.test(attribution.ga_cid || '');
  const clientId = hasCid ? attribution.ga_cid : 'cal.' + Math.floor(Date.now() / 1000);
  log.client_id_fallback = !hasCid;
  if (!env.GA4_API_SECRET) {
    log.outcome = 'GA4_API_SECRET not set';
    console.log('[cal-webhook]', JSON.stringify(log));
    return json({ error: 'not configured' }, 500);
  }

  const base = env.GA4_MP_DEBUG === '1'
    ? 'https://www.google-analytics.com/debug/mp/collect'
    : 'https://www.google-analytics.com/mp/collect';
  const url = `${base}?measurement_id=${GA4_MEASUREMENT_ID}&api_secret=${encodeURIComponent(env.GA4_API_SECRET)}`;
  const params = { method: 'cal', engagement_time_msec: 1 };
  if (!hasCid) params.client_id_fallback = true;
  if (attribution.gclid) params.gclid = attribution.gclid;
  if (attribution.fbclid) params.fbclid = attribution.fbclid;
  if (p.type) params.event_type = String(p.type).slice(0, 100);

  try {
    const res = await fetch(url, {
      method: 'POST',
      body: JSON.stringify({ client_id: clientId, events: [{ name: 'meeting_booked', params }] }),
    });
    log.ga4Status = res.status;
    if (env.GA4_MP_DEBUG === '1') log.ga4Validation = await res.text();
    log.outcome = res.ok ? 'meeting_booked sent' : 'meeting_booked failed ' + res.status;
  } catch (e) {
    log.outcome = 'meeting_booked failed ' + e.message;
  }

  console.log('[cal-webhook]', JSON.stringify(log));
  // Always 200 once verified so Cal.com doesn't retry and double-count.
  return json({ ok: true, outcome: log.outcome });
}
