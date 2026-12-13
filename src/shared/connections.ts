/** Payment providers that connect with an API key (read access), shared by the Worker and the dashboard. */
export const PAYMENT_PROVIDERS = ['stripe', 'revenuecat', 'polar', 'paypal'] as const;
export type PaymentProvider = (typeof PAYMENT_PROVIDERS)[number];

export const PROVIDER_NAMES: Record<PaymentProvider, string> = {
  stripe: 'Stripe',
  revenuecat: 'RevenueCat',
  polar: 'Polar',
  paypal: 'PayPal',
};

/** A provider's subscription snapshot. Money is in minor units of `currency`. */
export interface ProviderMetrics {
  currency: string;
  mrr: number | null;
  activeSubscriptions: number | null;
  trials: number | null;
  /** Other figures the provider reports as they come (RevenueCat's overview): value in major units for money. */
  extra?: { id: string; name: string; value: number; unit: string; period: string | null }[];
  at: number;
}

/** The read-only permissions Minilytics asks Stripe for. */
export const STRIPE_PERMISSIONS = [
  'rak_charge_read',
  'rak_subscription_read',
  'rak_invoice_read',
  'rak_customer_read',
  'rak_checkout_session_read',
  'rak_payment_intent_read',
] as const;

/**
 * Opens Stripe's "Create restricted key" form with the name filled in and these permissions already set to Read:
 * the owner only has to press "Create key". (A `permissions[]` per resource is how Stripe pre-fills the form.)
 */
export function stripeKeyLink(name = 'Minilytics') {
  const q = new URLSearchParams({ name });
  for (const p of STRIPE_PERMISSIONS) q.append('permissions[]', p);
  return `https://dashboard.stripe.com/apikeys/create?${q}`;
}
