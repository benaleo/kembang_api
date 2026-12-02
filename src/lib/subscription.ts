// Subscription helpers for customers who are tied to a transaction template.

// Today as YYYY-MM-DD in the shop's timezone (WIB)
export const todayInJakarta = (): string =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta' }).format(new Date());

// A template transaction was saved: make sure the customer's subscription is active.
// - not subscribed, or the subscription already ended -> it (re)starts now:
//   start = now, end = null
// - already active -> dates are left alone (editing a template never moves them);
//   only a missing start date is filled with now
export async function activateSubscription(supabase: any, customerId: number | null) {
  if (!customerId) return;

  const { data: customer, error: fetchError } = await supabase
    .from('customers')
    .select('is_subscribed, subs_at, subs_end_at')
    .eq('id', customerId)
    .maybeSingle();
  if (fetchError || !customer) {
    if (fetchError) console.error('activateSubscription fetch failed:', fetchError.message);
    return;
  }

  const now = new Date();
  const ended = !!customer.subs_end_at && new Date(customer.subs_end_at) <= now;

  let update: Record<string, unknown> | null = null;
  if (!customer.is_subscribed || ended) {
    update = { is_subscribed: true, subs_at: now.toISOString(), subs_end_at: null };
  } else if (!customer.subs_at) {
    update = { subs_at: now.toISOString() };
  }
  if (!update) return;

  const { error } = await supabase.from('customers').update(update).eq('id', customerId);
  if (error) console.error('activateSubscription failed:', error.message);
}

// A template transaction was deleted: when the customer has no template transaction
// left, the subscription ends today.
export async function endSubscriptionIfRemoved(supabase: any, customerId: number | null) {
  if (!customerId) return;
  const { count, error: countError } = await supabase
    .from('transactions')
    .select('id', { count: 'exact', head: true })
    .eq('customer_id', customerId)
    .not('template_id', 'is', null);
  if (countError) {
    console.error('endSubscriptionIfRemoved count failed:', countError.message);
    return;
  }
  if ((count ?? 0) > 0) return;

  const { error } = await supabase
    .from('customers')
    .update({ subs_end_at: new Date().toISOString() })
    .eq('id', customerId);
  if (error) console.error('endSubscriptionIfRemoved failed:', error.message);
}

export type LeaveWindow = {
  subs_off_start_at: string | null;
  subs_off_end_at: string | null;
};

// Leave ("cuti") covers [start, end] inclusive. An empty end means open-ended and an
// empty start means "until end"; with both empty there is no leave.
export function isOnLeave(leave: LeaveWindow | null | undefined, date: string): boolean {
  if (!leave) return false;
  const { subs_off_start_at: start, subs_off_end_at: end } = leave;
  if (!start && !end) return false;
  const day = date.slice(0, 10);
  if (start && day < start.slice(0, 10)) return false;
  if (end && day > end.slice(0, 10)) return false;
  return true;
}
