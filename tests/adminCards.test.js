import test from 'node:test';
import assert from 'node:assert/strict';

Object.assign(process.env, {
  BRITTNEY_NOTIFICATION_PHONE: '+15555550102', ALLOW_TWILIO_SIGNATURE_BYPASS: 'true', CONTEXT: 'test',
  RESEND_API_KEY: 'fake', RESEND_FROM_EMAIL: 'sender@example.com',
  TWILIO_ACCOUNT_SID: 'fake', TWILIO_AUTH_TOKEN: 'fake', TWILIO_SMS_FROM_NUMBER: '+15555550100',
  VITE_SUPABASE_URL: 'https://db.invalid', SUPABASE_SERVICE_ROLE_KEY: 'fake',
  SQUARE_API_BASE_URL: 'https://square.invalid', SQUARE_ACCESS_TOKEN: 'fake',
  SQUARE_LOCATION_ID: 'fake', ADMIN_EMAILS: 'owner@example.com', ALLOW_ADMIN_AUTH_BYPASS: 'false',
});

const calls = [];
let preference = 'email';
let failSms = false;
const bookingCall = () => calls.find(c => ['/rest/v1/rpc/create_admin_appointment', '/rest/v1/rpc/save_admin_appointment_card'].includes(c.path));
let email = 'owner@example.com';
globalThis.fetch = async (url, options = {}) => {
  const path = new URL(url).pathname;
  const body = options.body instanceof URLSearchParams ? Object.fromEntries(options.body)
    : options.body ? JSON.parse(options.body) : null;
  calls.push({ path, body });
  switch (path) {
    case '/emails': return Response.json({ id: 'mock' });
    case '/2010-04-01/Accounts/fake/Messages.json': return Response.json({}, { status: failSms ? 400 : 201 });
    case '/rest/v1/client_messages': return Response.json({});
    case '/auth/v1/user': return Response.json({ id: 'owner', email });
    case '/rest/v1/customers': return Response.json({ id: 'selected', square_customer_id: 'existing-sq' });
    case '/rest/v1/rpc/find_matching_customer_identity': return Response.json([]);
    case '/v2/customers': return Response.json({ customer: { id: 'sq' } });
    case '/v2/cards': return Response.json({ card: { id: 'verified', enabled: body.source_id === 'valid' } });
    case '/rest/v1/rpc/create_admin_appointment':
    case '/rest/v1/rpc/save_admin_appointment_card':
      if (body.p_booking?.p_note === 'conflict') {
        return Response.json({ code: 'P0001', message: 'Requested time overlaps another appointment' }, { status: 400 });
      }
      return Response.json({ appointment_id: 'apt' });
    case '/v2/cards/verified/disable': return Response.json({});
    case '/rest/v1/appointments': return Response.json({
      id: 'apt', booking_request_number: 123, customer_id: 'actual', customers: { id: 'actual', card_on_file_status: 'missing',
        email: 'customer@example.com', phone: '5555550101', communication_preference: preference },
      appointment_services: [{ service_name_snapshot: 'Manicure' }], start_at: '2030-02-12T17:00:00Z',
      total_duration_minutes: 45, estimated_total_text: 'Estimated total is $80.00',
      estimated_total_min: 80, service_payment_status: 'unpaid', status: 'confirmed',
    });
    case '/rest/v1/appointment_services':
    case '/rest/v1/appointment_payment_records':
    case '/rest/v1/appointment_financial_events':
    case '/rest/v1/appointment_action_audit':
    case '/rest/v1/rpc/deduct_inventory_for_completed_appointment': return Response.json([]);
    default: throw new Error('Unexpected request');
  }
};
const { handler } = await import('../netlify/functions/admin-appointments.js');
const { handler: publicBooking } = await import('../netlify/functions/create-booking.js');
const booking = { action: 'create_admin_appointment', communicationPreference: 'email',
  firstName: 'Test', lastName: 'Customer', phone: '5552223333', email: 'test@example.com',
  serviceIds: ['service'], startAt: '2030-02-12T17:00:00Z' };
const post = (payload) => {
  calls.length = 0;
  return handler({ httpMethod: 'POST', headers: { authorization: 'Bearer fake' }, body: JSON.stringify(payload) });
};

test('cardless booking requires admin authorization and public validation still requires a card', async () => {
  assert.equal((await handler({ httpMethod: 'POST', body: JSON.stringify(booking) })).statusCode, 401);
  email = 'other@example.com';
  assert.equal((await post(booking)).statusCode, 403);
  email = 'owner@example.com';
  const response = await publicBooking({ httpMethod: 'POST', body: JSON.stringify({
    ...booking, admin: true, addCard: false, date: '2030-02-12', time: '12:00', idempotencyKey: 'key', policyAcknowledged: true,
  }) });
  assert.deepEqual(Object.keys(JSON.parse(response.body).errors), ['squareCardToken']);
});

test('unchecked admin booking uses the original RPC without Square', async () => {
  assert.equal((await post(booking)).statusCode, 200);
  assert.equal(bookingCall().path, '/rest/v1/rpc/create_admin_appointment');
  assert.ok(!calls.some(c => c.path.startsWith('/v2/')));
});

test('checked booking fails closed for missing or disabled cards', async () => {
  for (const squareCardToken of ['', 'invalid']) {
    const response = await post({ ...booking, addCard: true, squareCardToken });
    assert.notEqual(response.statusCode, 200);
    assert.ok(!calls.some(c => c.path.includes('admin_appointment')));
  }
});

test('checked booking persists only Square identifiers and metadata with the booking', async () => {
  assert.equal((await post({ ...booking, addCard: true, squareCardToken: 'valid' })).statusCode, 200);
  const { path, body } = bookingCall();
  assert.equal(path, '/rest/v1/rpc/save_admin_appointment_card');
  assert.equal(body.p_square_card_id, 'verified');
  assert.equal(body.p_booking.p_start_at, booking.startAt);
  assert.ok(!JSON.stringify(body).includes('valid'));
});

test('later attachment uses the appointment customer, ignoring browser customer IDs', async () => {
  assert.equal((await post({ action: 'add_card', appointmentId: 'apt', customerId: 'other', squareCardToken: 'valid' })).statusCode, 200);
  const { body } = calls.at(-1);
  assert.equal(body.p_expected_customer_id, 'actual');
  assert.equal(body.p_appointment_id, 'apt');
  assert.equal(body.p_booking, null);
});

test('missing card blocks charges but permits completion without payment changes', async () => {
  for (const target of ['late', 'no_show', 'service', 'service_remaining_balance']) {
    assert.match((await post({ action: 'charge', appointmentId: 'apt', target })).body, /active card on file/);
  }
  assert.equal((await post({ action: 'set_status', appointmentId: 'apt', status: 'completed' })).statusCode, 200);
  const patch = calls.find(c => c.path.endsWith('/appointments') && c.body).body;
  assert.deepEqual(patch, { status: 'completed', updated_at: patch.updated_at });
  assert.ok(!calls.some(c => c.path.includes('payment_records') || c.path.includes('/v2/')));
});

test('a rejected booking disables the newly verified Square card', async () => {
  const response = await post({ ...booking, addCard: true, squareCardToken: 'valid', note: 'conflict' });
  assert.match(response.body, /overlaps/);
  assert.equal(calls.at(-1).path, '/v2/cards/verified/disable');
});

test('selected customer is booked by ID with or without card entry', async () => {
  for (const addCard of [false, true]) {
    const response = await post({
      ...booking, customerId: 'selected', communicationPreference: undefined,
      addCard, squareCardToken: addCard ? 'valid' : undefined,
    });
    assert.equal(response.statusCode, 200);
    const { body } = bookingCall();
    const params = addCard ? body.p_booking : body;
    assert.equal(params.p_customer_id, 'selected');
    assert.equal(params.p_first_name, null);
    assert.equal(params.p_communication_preference, null);
    assert.ok(!calls.some(c => c.path.includes('find_matching_customer_identity')));
    if (addCard) {
      assert.equal(body.p_expected_customer_id, 'selected');
      assert.equal(body.p_square_customer_id, 'existing-sq');
    }
  }
});

test('manual confirmations use saved or newly selected channels exactly once', async () => {
  for (const channel of ['sms', 'both', 'email']) {
    preference = channel;
    for (const existing of [true, false]) {
      const response = await post({ ...booking, customerId: existing ? 'selected' : null,
        communicationPreference: existing ? 'email' : channel, smsConsentAcknowledged: !existing,
        addCard: existing, squareCardToken: existing ? 'valid' : undefined });
      assert.equal(JSON.parse(response.body).notificationWarning, false);
      const texts = calls.filter(c => c.path.endsWith('/Messages.json'));
      const emails = calls.filter(c => c.path === '/emails');
      assert.equal(texts.length, channel === 'email' ? 0 : 1);
      assert.equal(emails.length, channel === 'sms' ? 0 : 1);
      if (texts.length) assert.match(texts[0].body.Body, /confirmed.*Manicure/);
      if (emails.length) assert.match(emails[0].body.subject, /Confirmed/);
      if (!existing && texts.length) assert.ok(calls.some(c => c.body?.sms_consent_given));
      assert.ok(!calls.some(c => c.path.endsWith('client_messages')));
    }
  }
});

test('new SMS recipients require consent and failed sends leave the booking intact', async () => {
  assert.match((await post({ ...booking, communicationPreference: 'sms' })).body, /agreed/);
  assert.ok(!bookingCall());
  preference = 'both';
  failSms = true;
  const response = await post({ ...booking, communicationPreference: 'both', smsConsentAcknowledged: true });
  assert.equal(response.statusCode, 200);
  assert.equal(JSON.parse(response.body).notificationWarning, true);
  assert.ok(calls.some(c => c.path === '/emails'));
  assert.ok(calls.some(c => c.body?.status === 'failed' && c.body.channel === 'sms'));
  failSms = false;
  preference = 'email';
});

test('owner reminder follows current preferences for confirmed bookings', async () => {
  const { handler: inbound } = await import('../netlify/functions/twilio-inbound.js');
  for (const channel of ['sms', 'both', 'email']) {
    preference = channel;
    calls.length = 0;
    const response = await inbound({
      body: new URLSearchParams({ From: process.env.BRITTNEY_NOTIFICATION_PHONE, Body: 'remind 123' }).toString(),
    });
    assert.match(response.body, /reminder.*sent/);
    assert.equal(calls.filter(c => c.path.endsWith('Messages.json')).length, channel === 'email' ? 0 : 1);
    assert.equal(calls.filter(c => c.path === '/emails').length, channel === 'sms' ? 0 : 1);
  }
});
