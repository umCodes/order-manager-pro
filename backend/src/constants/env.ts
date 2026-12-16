import { config } from "dotenv";

config();

export const ENV = {
  ZOHO_REFRESH_TOKEN: process.env.ZOHO_REFRESH_TOKEN,

  CLIENT_ID: process.env.CLIENT_ID,
  CLIENT_SECRET: process.env.CLIENT_SECRET,

  ORGANIZATION_ID: process.env.ORGANIZATION_ID,
  REDIRECT_URI: process.env.REDIRECT_URI,

  /** Printed as the invoice header's shop name (Amharic invoices, and page 1 of the bilingual am+en receipt). */
  BUSINESS_NAME_AM: process.env.BUSINESS_NAME_AM,
  /** Printed as the invoice header's shop name for English invoices, and Arabic ones. */
  BUSINESS_NAME_EN: process.env.BUSINESS_NAME_EN,

  TELEGRAM_CHANNEL_LINK: process.env.TELEGRAM_CHANNEL_LINK,
  TELEGRAM_CHATID: process.env.TELEGRAM_CHATID,
  TELEGRAM_TOKEN: process.env.TELEGRAM_TOKEN,
  PORT: process.env.PORT || 3000,

  WA_PREP_NUM: process.env.WA_PREP_NUM,
  WA_TOKEN: process.env.WA_TOKEN,
  WA_VERIFY_TOKEN: process.env.WA_VERIFY_TOKEN,
  WA_PHONE_NUMBER_ID: process.env.WA_PHONE_NUMBER_ID || "1250845681454031",
  /** WhatsApp Business Account that owns the message templates. Optional: looked up from WA_TOKEN's granted assets when unset. */
  WA_BUSINESS_ACCOUNT_ID: process.env.WA_BUSINESS_ACCOUNT_ID,
  /** Meta app id, for uploading a template's sample header file. Optional: read off WA_TOKEN when unset. */
  WA_APP_ID: process.env.WA_APP_ID,

  WA_PAYMENT_NOTIFICATION_TEMPLATE_AM: process.env.WA_PAYMENT_NOTIFICATION_TEMPLATE_AM,
  WA_PAYMENT_NOTIFICATION_TEMPLATE_AR: process.env.WA_PAYMENT_NOTIFICATION_TEMPLATE_AR,
  WA_PAYMENT_NOTIFICATION_TEMPLATE_EN: process.env.WA_PAYMENT_NOTIFICATION_TEMPLATE_EN,

  WA_BALANCE_NOTIFICATION_TEMPLATE_AM: process.env.WA_BALANCE_NOTIFICATION_TEMPLATE_AM,
  WA_BALANCE_NOTIFICATION_TEMPLATE_AR: process.env.WA_BALANCE_NOTIFICATION_TEMPLATE_AR,
  WA_BALANCE_NOTIFICATION_TEMPLATE_EN: process.env.WA_BALANCE_NOTIFICATION_TEMPLATE_EN,

  /** Number given to customers (via the auto-reply) as the one to contact instead, since this webhook's number isn't monitored. */
  WA_SUPPORT_NUMBER: process.env.WA_SUPPORT_NUMBER,

  RESEND_API_KEY: process.env.RESEND_API_KEY,
  RESEND_FROM_EMAIL: process.env.RESEND_FROM_EMAIL,
  /** Mailbox that gets notified of every inbound WhatsApp message. */
  WA_NOTIFY_EMAIL_TO: process.env.WA_NOTIFY_EMAIL_TO,

  REDIS_URL: process.env.REDIS_URL,

};

// Not part of ENV/validateEnv: NODE_ENV is optional (absence means dev), and
// FRONTEND_URL is only required in production, not on every request.
export const IS_PRODUCTION = process.env.NODE_ENV === "production";
export const FRONTEND_URL = process.env.FRONTEND_URL;
/** Origin of the standalone customer-manager app (see /customer-manager) — optional, only needed in production if that app is deployed. */
export const CUSTOMER_MANAGER_URL = process.env.CUSTOMER_MANAGER_URL;/**
 * Shared secret a scheduler (e.g. cron-job.org) sends in the X-Cron-Secret
 * header to trigger the automatic daily report. Optional: unset, the
 * scheduled endpoint refuses every call.
 */
export const CRON_SECRET = process.env.CRON_SECRET;

/**
 * The preparers' Telegram group. Optional: while the group features are
 * being built, every message the app posts to the channel (TELEGRAM_CHATID)
 * is copied here too — sent, replied to, edited and deleted alongside it.
 * Unset, nothing is copied.
 */
export const TELEGRAM_GROUP_CHATID = process.env.TELEGRAM_GROUP_CHATID;

/**
 * ElevenLabs API key, for transcribing WhatsApp voice notes (services/ai).
 * Optional: unset, the Transcribe button answers that transcription isn't
 * set up, and nothing else is affected.
 */
export const ELEVENLABS_API_KEY = process.env.ELEVENLABS_API_KEY;
/** ElevenLabs speech-to-text model. Optional, defaults to their newest, "scribe_v3" (Nov 2026). */
export const ELEVENLABS_STT_MODEL = process.env.ELEVENLABS_STT_MODEL || "scribe_v3";

/**
 * Google Contacts sync (services/google/contacts.ts). All three optional:
 * with any unset, new contacts simply aren't copied to Google. The refresh
 * token comes from the one-time `npx tsx src/dev/googleContactsAuth.ts`.
 */
export const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID;
export const GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET;
export const GOOGLE_REFRESH_TOKEN = process.env.GOOGLE_REFRESH_TOKEN;
