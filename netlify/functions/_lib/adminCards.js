import { supabaseAdmin } from './supabaseAdmin.js';
import { disableCardOnFile, ensureSquareCustomer, storeCardOnFile } from './square.js';

async function disableSafely(cardId) {
  try {
    await disableCardOnFile({ cardId });
  } catch {
    console.error('Admin card cleanup failed.');
  }
}

export async function saveAdminCard({ token, booking, appointmentId }) {
  if (typeof token !== 'string' || !token.trim()) throw new Error('Card token required.');
  if (!process.env.SQUARE_ACCESS_TOKEN || !process.env.SQUARE_LOCATION_ID) {
    throw new Error('Square is not configured.');
  }

  let customer;
  if (booking?.p_customer_id) {
    const { data, error } = await supabaseAdmin.from('customers')
      .select('id,first_name,last_name,email,phone,square_customer_id,square_card_id')
      .eq('id', booking.p_customer_id).single();
    if (error || !data) throw new Error('Customer not found. Refresh and try again.');
    customer = { ...data, customer_id: data.id };
  } else if (booking) {
    const { p_first_name, p_last_name, p_email, p_phone } = booking;
    const { data, error } = await supabaseAdmin.rpc('find_matching_customer_identity', {
      p_first_name, p_last_name, p_email, p_phone,
    });
    if (error) throw error;
    customer = { ...data?.[0], first_name: p_first_name, last_name: p_last_name, email: p_email, phone: p_phone };
  } else {
    if (!appointmentId) throw new Error('Appointment required.');
    const { data, error } = await supabaseAdmin.from('appointments')
      .select('customer_id, customers(first_name,last_name,email,phone,square_customer_id,square_card_id,card_on_file_status)')
      .eq('id', appointmentId).is('archived_at', null).single();
    if (error || !data?.customers) throw new Error('Appointment customer not found.');
    customer = { ...data.customers, customer_id: data.customer_id };
    if (customer.square_customer_id && customer.square_card_id && customer.card_on_file_status === 'on_file') {
      throw new Error('Customer already has a saved card. Refresh the appointment.');
    }
  }

  let squareCustomerId;
  let card;
  try {
    const squareCustomer = await ensureSquareCustomer({
      existingSquareCustomerId: customer.square_customer_id,
      firstName: customer.first_name, lastName: customer.last_name,
      email: customer.email, phone: customer.phone,
      customerId: customer.customer_id || crypto.randomUUID(),
    });
    squareCustomerId = squareCustomer.squareCustomerId;
    if (!squareCustomerId) throw new Error();
    card = await storeCardOnFile({ squareCustomerId, cardToken: token, idempotencyKey: crypto.randomUUID() });
    if (!card.cardId || card.status !== 'on_file') throw new Error();
  } catch {
    throw new Error('Square could not verify the card. Please check the details and try again.');
  }

  const { data, error } = await supabaseAdmin.rpc('save_admin_appointment_card', {
    p_booking: booking ?? null, p_appointment_id: appointmentId ?? null,
    p_expected_customer_id: customer.customer_id ?? null, p_expected_card_id: customer.square_card_id ?? null,
    p_square_customer_id: squareCustomerId, p_square_card_id: card.cardId,
    p_card_brand: card.cardBrand, p_card_last4: card.cardLast4,
  });
  if (error) {
    // Only disable on a definite database rejection, never on an ambiguous network failure.
    if (/^[A-Z0-9]{5}$/.test(error.code)) await disableSafely(card.cardId);
    throw error;
  }
  if (customer.square_card_id && customer.square_card_id !== card.cardId) {
    await disableSafely(customer.square_card_id);
  }
  return data;
}
