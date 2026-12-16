import { describeMessage } from "./messageContent.mjs";
import { getWhatsAppMedia } from "../services/whatsapp/client.mjs";
import { findCustomerByPhone, summarizeCustomer } from "../services/zoho/customers.mjs";
import { sendEmail } from "../services/email/client.mjs";

/** The business runs on UTC+3 (Saudi Arabia / Ethiopia), same as the backend's businessDate.ts. */
const BUSINESS_TIMEZONE = "Asia/Riyadh";
/** A message that reaches us later than this after it was sent is flagged as late (e.g. WhatsApp retrying a delivery). */
const LATE_AFTER_MS = 5 * 60 * 1000;
/**
 * Invisible padding as the email's preview text: inbox lists and phone
 * notifications show the first ~100-150 characters of an email under the
 * subject, and the subject already is the message — without this they'd
 * show the header ("WhatsApp New message 5:44 am ...") there.
 */
const PREVIEW_FILLER = "&#847;&zwnj;&nbsp;".repeat(120);
const INLINE_IMAGE_TYPES = ["image/jpeg", "image/png", "image/webp", "image/gif"];

const COLORS = {
    brand: "#075E54",
    green: "#25D366",
    page: "#f0f2f5",
    chat: "#efeae2",
    text: "#111b21",
    muted: "#667781",
    border: "#e9edef",
};

const TYPE_LABELS = {
    text: "💬 Text message",
    image: "📷 Photo",
    audio: "🎤 Voice message / audio",
    video: "🎬 Video",
    document: "📄 Document",
    sticker: "🏷️ Sticker",
    location: "📍 Location",
    contacts: "👤 Contact card",
    button: "🔘 Button reply",
    interactive: "🔘 Menu reply",
};

function escapeHtml(value) {
    return String(value ?? "").replace(/[&<>"']/g, (char) => (
        { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[char]
    ));
}

/** Escaped, with line breaks kept. */
function multiline(value) {
    return escapeHtml(value).replace(/\r?\n/g, "<br/>");
}

function typeLabel(type) {
    return TYPE_LABELS[type] ?? `❔ ${type} (not shown here)`;
}

function formatPhone(waId) {
    const digits = String(waId ?? "").replace(/\D/g, "");
    return digits ? `+${digits}` : "Unknown number";
}

function formatDateTime(ms) {
    return new Intl.DateTimeFormat("en-GB", {
        timeZone: BUSINESS_TIMEZONE,
        weekday: "short",
        day: "numeric",
        month: "short",
        year: "numeric",
        hour: "numeric",
        minute: "2-digit",
        hour12: true,
    }).format(new Date(ms));
}

function formatTime(ms) {
    return new Intl.DateTimeFormat("en-GB", {
        timeZone: BUSINESS_TIMEZONE,
        hour: "numeric",
        minute: "2-digit",
        hour12: true,
    }).format(new Date(ms));
}

function formatDuration(ms) {
    const minutes = Math.round(ms / 60000);
    if (minutes < 60) return `${minutes} minute${minutes === 1 ? "" : "s"}`;
    const hours = Math.round(minutes / 60);
    if (hours < 48) return `${hours} hour${hours === 1 ? "" : "s"}`;
    const days = Math.round(hours / 24);
    return `${days} day${days === 1 ? "" : "s"}`;
}

function formatMoney(amount, currency) {
    const value = Number(amount);
    if (!Number.isFinite(value)) return undefined;
    if (value === 0) return "Nothing outstanding";
    const formatted = value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    return currency ? `${formatted} ${currency}` : formatted;
}

/** A one-line plain-text version of the message, for the subject and the inbox preview. */
function previewText(message, content) {
    if (content.type === "text") return content.text;
    if (content.caption) return `${typeLabel(content.type)}: ${content.caption}`;
    if (content.type === "document" && content.filename) return `${typeLabel(content.type)}: ${content.filename}`;
    if (content.type === "location") return `${typeLabel(content.type)}${content.name ? `: ${content.name}` : ""}`;
    if (message.type === "button") return message.button?.text ?? typeLabel("button");
    if (message.type === "interactive") {
        return message.interactive?.button_reply?.title ?? message.interactive?.list_reply?.title ?? typeLabel("interactive");
    }
    return typeLabel(content.type);
}

function truncate(value, length) {
    const text = String(value ?? "").replace(/\s+/g, " ").trim();
    return text.length > length ? `${text.slice(0, length - 1)}…` : text;
}

async function downloadMedia(content) {
    if (!content.mediaId) return undefined;
    try {
        const { buffer, mimeType } = await getWhatsAppMedia(content.mediaId);
        const cleanType = mimeType?.split(";")[0]?.trim();
        const extension = cleanType?.split("/")[1] ?? "bin";
        return {
            filename: content.filename ?? `${content.type}.${extension}`,
            base64: buffer.toString("base64"),
            mimeType: cleanType,
        };
    } catch (error) {
        console.error(`Error downloading media ${content.mediaId} for email attachment:`, error);
        return undefined;
    }
}

function badge(text, background, color) {
    return `<span style="display:inline-block;padding:3px 9px;border-radius:999px;background:${background};color:${color};font-size:12px;font-weight:600;">${escapeHtml(text)}</span>`;
}

function detailRow(label, valueHtml) {
    return `<tr>
        <td style="padding:7px 0;color:${COLORS.muted};font-size:13px;width:120px;vertical-align:top;">${escapeHtml(label)}</td>
        <td style="padding:7px 0;color:${COLORS.text};font-size:14px;vertical-align:top;">${valueHtml}</td>
    </tr>`;
}

function senderHtml({ phone, profileName, customer }) {
    const name = customer?.personName || customer?.customerName || profileName || phone;
    const lines = [];
    if (customer?.personName && customer?.customerName && customer.personName !== customer.customerName) {
        lines.push(escapeHtml(customer.customerName));
    }
    if (customer?.companyName && customer.companyName !== customer.customerName) lines.push(escapeHtml(customer.companyName));
    lines.push(escapeHtml(phone));

    const badges = [
        badge("WhatsApp", "#d9fdd3", COLORS.brand),
        customer ? badge("Zoho customer", "#e7f0ff", "#1a56db") : badge("Not found in Zoho", "#f1f3f5", COLORS.muted),
    ];

    return `<div style="font-size:20px;font-weight:700;color:${COLORS.text};line-height:1.3;">${escapeHtml(name)}</div>
        <div style="margin-top:4px;color:${COLORS.muted};font-size:14px;line-height:1.5;">${lines.join(" &nbsp;·&nbsp; ")}</div>
        <div style="margin-top:10px;">${badges.join("&nbsp;")}</div>`;
}

/** The inside of the chat bubble: what the customer sent, as close to how WhatsApp shows it as email allows. */
function bubbleBodyHtml(message, content, media, inlineImageId) {
    const parts = [];

    if (message.context?.forwarded || message.context?.frequently_forwarded) {
        parts.push(`<div style="color:${COLORS.muted};font-size:12px;font-style:italic;margin-bottom:6px;">↪ Forwarded</div>`);
    } else if (message.context?.id) {
        parts.push(`<div style="border-left:3px solid ${COLORS.green};background:#f5f6f6;padding:6px 10px;border-radius:4px;color:${COLORS.muted};font-size:12px;margin-bottom:8px;">↩ Replying to an earlier message</div>`);
    }

    if (inlineImageId) {
        parts.push(`<img src="cid:${inlineImageId}" alt="${escapeHtml(media.filename)}" style="display:block;max-width:100%;width:auto;max-height:420px;border-radius:6px;margin-bottom:6px;"/>`);
    }

    if (content.type === "text") {
        parts.push(`<div dir="auto" style="font-size:15px;line-height:1.5;color:${COLORS.text};">${multiline(content.text)}</div>`);
    } else if (content.type === "location") {
        const { latitude, longitude } = content;
        const address = message.location?.address;
        const mapsUrl = `https://www.google.com/maps?q=${encodeURIComponent(`${latitude},${longitude}`)}`;
        parts.push(`<div style="font-size:15px;color:${COLORS.text};font-weight:600;">📍 ${escapeHtml(content.name || "Shared location")}</div>`);
        if (address) parts.push(`<div dir="auto" style="font-size:13px;color:${COLORS.muted};margin-top:2px;">${escapeHtml(address)}</div>`);
        parts.push(`<div style="font-size:12px;color:${COLORS.muted};margin-top:2px;">${escapeHtml(latitude)}, ${escapeHtml(longitude)}</div>`);
        parts.push(`<a href="${mapsUrl}" style="display:inline-block;margin-top:10px;padding:8px 14px;background:${COLORS.brand};color:#ffffff;text-decoration:none;border-radius:6px;font-size:13px;font-weight:600;">Open in Google Maps</a>`);
    } else if (message.type === "contacts") {
        for (const shared of message.contacts ?? []) {
            const sharedName = shared?.name?.formatted_name || "Contact";
            const phones = (shared?.phones ?? []).map((p) => p?.phone || p?.wa_id).filter(Boolean);
            parts.push(`<div style="font-size:15px;color:${COLORS.text};">👤 <strong>${escapeHtml(sharedName)}</strong>${phones.length ? ` — ${escapeHtml(phones.join(", "))}` : ""}</div>`);
        }
    } else if (message.type === "button" || message.type === "interactive") {
        parts.push(`<div dir="auto" style="font-size:15px;color:${COLORS.text};">🔘 ${escapeHtml(previewText(message, content))}</div>`);
    } else if (content.mediaId) {
        if (!inlineImageId) {
            const name = content.type === "document" && content.filename ? content.filename : typeLabel(content.type);
            parts.push(`<div style="font-size:15px;color:${COLORS.text};">${escapeHtml(name)}</div>`);
        }
        if (content.caption) {
            parts.push(`<div dir="auto" style="font-size:15px;line-height:1.5;color:${COLORS.text};margin-top:4px;">${multiline(content.caption)}</div>`);
        }
        parts.push(`<div style="font-size:12px;color:${COLORS.muted};margin-top:6px;">${media
            ? `📎 ${escapeHtml(media.filename)} is attached to this email`
            : "⚠️ The file couldn't be downloaded from WhatsApp — open the chat in the app to see it"}</div>`);
    } else {
        parts.push(`<div style="font-size:14px;color:${COLORS.muted};">This kind of message (${escapeHtml(content.type)}) can't be shown here. Open the chat in the app or on WhatsApp.</div>`);
    }

    return parts.join("\n");
}

function buildHtml({ message, content, customer, profileName, sentAt, receivedAt, media, inlineImageId }) {
    const phone = formatPhone(message.from);
    const name = customer?.personName || customer?.customerName || profileName || phone;
    const lateBy = receivedAt - sentAt;

    const details = [
        detailRow("Sent", `<strong>${escapeHtml(formatDateTime(sentAt))}</strong> <span style="color:${COLORS.muted};">(UTC+3)</span>`),
    ];
    if (lateBy > LATE_AFTER_MS) {
        details.push(detailRow("Received", `${escapeHtml(formatDateTime(receivedAt))} <span style="color:${COLORS.muted};">(UTC+3)</span><br/>
            <span style="display:inline-block;margin-top:4px;padding:3px 8px;border-radius:4px;background:#fff4e5;color:#8a4b00;font-size:12px;">⏱ Arrived ${escapeHtml(formatDuration(lateBy))} after it was sent</span>`));
    }
    details.push(detailRow("Type", escapeHtml(typeLabel(content.type))));
    details.push(detailRow("Channel", "WhatsApp Business"));
    if (profileName && profileName !== name) details.push(detailRow("WhatsApp name", escapeHtml(profileName)));
    const balance = customer ? formatMoney(customer.outstandingBalance, customer.currency) : undefined;
    if (balance) details.push(detailRow("Balance", escapeHtml(balance)));

    return `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/></head>
<body style="margin:0;padding:0;background:${COLORS.page};font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;">
<div style="display:none;font-size:1px;line-height:1px;max-height:0;max-width:0;overflow:hidden;opacity:0;mso-hide:all;">${PREVIEW_FILLER}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${COLORS.page};padding:24px 12px;">
<tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border-radius:12px;overflow:hidden;border:1px solid ${COLORS.border};">

  <tr><td style="background:${COLORS.brand};padding:18px 24px;">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>
      <td style="color:#ffffff;">
        <div style="font-size:12px;letter-spacing:1px;text-transform:uppercase;opacity:0.85;">💬 WhatsApp</div>
        <div style="font-size:18px;font-weight:700;margin-top:2px;">New message</div>
      </td>
      <td align="right" style="color:#d9fdd3;font-size:13px;white-space:nowrap;">${escapeHtml(formatTime(sentAt))}</td>
    </tr></table>
  </td></tr>

  <tr><td style="padding:22px 24px 8px;">${senderHtml({ phone, profileName, customer })}</td></tr>

  <tr><td style="padding:14px 24px;">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${COLORS.chat};border-radius:10px;">
      <tr><td style="padding:16px;">
        <table role="presentation" cellpadding="0" cellspacing="0" style="max-width:100%;"><tr><td style="background:#ffffff;border-radius:0 10px 10px 10px;padding:10px 12px 6px;box-shadow:0 1px 1px rgba(11,20,26,0.13);">
          ${bubbleBodyHtml(message, content, media, inlineImageId)}
          <div style="text-align:right;font-size:11px;color:${COLORS.muted};margin-top:4px;">${escapeHtml(formatTime(sentAt))}</div>
        </td></tr></table>
      </td></tr>
    </table>
  </td></tr>

  <tr><td style="padding:4px 24px 18px;">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-top:1px solid ${COLORS.border};">
      ${details.join("\n")}
    </table>
  </td></tr>

  <tr><td style="background:#f7f8fa;padding:14px 24px;color:${COLORS.muted};font-size:12px;line-height:1.5;border-top:1px solid ${COLORS.border};">
    Reply from the WhatsApp tab on the app's Messages page.<br/>
    <span style="color:#a0a9b0;">Message ID: ${escapeHtml(message.id)}</span>
  </td></tr>

</table>
</td></tr>
</table>
</body>
</html>`;
}

/**
 * Emails a notification for every inbound WhatsApp message: who sent it (the
 * Zoho customer it matches, else their WhatsApp profile name), when it was
 * sent (business time, flagged if it reached us late), the message itself
 * styled like a WhatsApp chat bubble, and any file attached (photos also
 * shown inline).
 */
export async function notifyByEmail(message, { profileName, receivedAt = Date.now() } = {}) {
    const to = process.env.WA_NOTIFY_EMAIL_TO;
    if (!to) {
        console.log("WA_NOTIFY_EMAIL_TO not set, skipping email notification");
        return;
    }

    const content = describeMessage(message);
    const sentAt = message.timestamp ? Number(message.timestamp) * 1000 : receivedAt;

    let customer;
    try {
        customer = summarizeCustomer(await findCustomerByPhone(message.from));
    } catch (error) {
        console.error(`Error looking up Zoho contact for ${message.from}:`, error);
    }

    const media = await downloadMedia(content);
    const attachments = [];
    let inlineImageId;
    if (media) {
        attachments.push({ filename: media.filename, content: media.base64 });
        // Photos and stickers are also shown in the email itself (the attachment above stays downloadable).
        if (INLINE_IMAGE_TYPES.includes(media.mimeType)) {
            inlineImageId = `wa-media-${String(message.id).replace(/[^A-Za-z0-9]/g, "").slice(-24) || "image"}`;
            attachments.push({ filename: `preview-${media.filename}`, content: media.base64, contentId: inlineImageId });
        }
    }

    // Laid out for a phone notification: the sender is the customer (or the
    // number, when no Zoho customer has it) and the subject is the message.
    const senderName = customer?.customerName || customer?.personName || formatPhone(message.from);
    const subject = truncate(previewText(message, content), 150) || typeLabel(content.type);
    const html = buildHtml({ message, content, customer, profileName, sentAt, receivedAt, media, inlineImageId });

    await sendEmail(to, subject, html, attachments.length ? attachments : undefined, { fromName: senderName });
}
