import { randomUUID } from "node:crypto"
import { redisClient } from "../../config/redis.js"

/**
 * WhatsApp conversation history in Redis, in the same layout the webhook
 * Lambda (wa-webhook-lambda/state/chatStore.mjs) writes inbound messages
 * with — so both read and write one shared store:
 *   chats:contacts             zset  wa_id -> last activity (ms)
 *   chats:<wa_id>:index        zset  YYYY-MM-DD -> day (ms)
 *   chats:<wa_id>:<YYYY-MM-DD> hash  message id -> message JSON
 *   chats:<wa_id>:msgday       hash  message id -> YYYY-MM-DD
 * Every message keeps a 7-day TTL. Stored messages are WhatsApp's own message
 * objects plus `direction` ("in" | "out"), `timestamp` (ms), and optionally
 * `status` / `reaction` merged in later by the Lambda.
 */

const TTL_SECONDS = 7 * 24 * 60 * 60

export type StoredChatMessage = {
    id: string
    direction: "in" | "out"
    timestamp: number
    type: string
    status?: string
    reaction?: string
    [key: string]: any
}

/** Normalizes a phone number to WhatsApp's wa_id form: digits only, with any leading "00" dropped. */
export function toWaId(phone: string): string {
    return String(phone).replace(/\D/g, "").replace(/^00/, "")
}

/**
 * The stored conversation a number belongs to: an existing one whose number
 * ends in the same 9 digits (tolerating country-code / leading-zero
 * differences, as the chat list does), else the number as a wa_id. Keeps a
 * send recorded under the number as Zoho has it (e.g. "05...") in the same
 * conversation as the customer's own messages (e.g. "9665...").
 */
export async function resolveChatPhone(to: string): Promise<string> {
    const phone = toWaId(to)
    const key = phone.replace(/^0/, "").slice(-9)
    const existing = await redisClient.zRange("chats:contacts", 0, -1, { REV: true })
    if (existing.includes(phone)) return phone
    return existing.find((candidate) => candidate.replace(/^0/, "").slice(-9) === key) ?? phone
}

/** Every phone number with stored history, most recent activity first. */
export async function listChatPhones(): Promise<{ phone: string; lastActivity: number }[]> {
    const rows = await redisClient.zRangeWithScores("chats:contacts", 0, -1, { REV: true })
    return rows.map((row) => ({ phone: row.value, lastActivity: row.score }))
}

/** All stored messages for a phone number, oldest first. */
export async function getChatMessages(phone: string): Promise<StoredChatMessage[]> {
    const days = await redisClient.zRange(`chats:${phone}:index`, 0, -1)
    const messages: StoredChatMessage[] = []
    for (const day of days) {
        const hash = await redisClient.hGetAll(`chats:${phone}:${day}`)
        for (const raw of Object.values(hash)) {
            try {
                messages.push(JSON.parse(raw))
            } catch {
                // Skip a malformed entry rather than failing the whole conversation.
            }
        }
    }
    return messages.sort((a, b) => a.timestamp - b.timestamp)
}

/** The newest stored message for a phone number, reading only its latest day. */
export async function getLastChatMessage(phone: string): Promise<StoredChatMessage | undefined> {
    const [day] = await redisClient.zRange(`chats:${phone}:index`, 0, 0, { REV: true })
    if (!day) return undefined
    const hash = await redisClient.hGetAll(`chats:${phone}:${day}`)
    let latest: StoredChatMessage | undefined
    for (const raw of Object.values(hash)) {
        try {
            const message: StoredChatMessage = JSON.parse(raw)
            if (!latest || message.timestamp > latest.timestamp) latest = message
        } catch {
            // ignore malformed entry
        }
    }
    return latest
}

/** Appends one outbound message to the conversation, mirroring the Lambda's appendChatMessage. */
export async function appendOutboundChatMessage(phone: string, message: Omit<StoredChatMessage, "direction" | "timestamp">) {
    const now = Date.now()
    const day = new Date(now).toISOString().slice(0, 10)
    const stored: StoredChatMessage = { ...message, direction: "out", timestamp: now } as StoredChatMessage
    const dayKey = `chats:${phone}:${day}`
    const msgDayKey = `chats:${phone}:msgday`
    const indexKey = `chats:${phone}:index`

    await redisClient.hSet(dayKey, stored.id, JSON.stringify(stored))
    await redisClient.hSet(msgDayKey, stored.id, day)
    await redisClient.expire(dayKey, TTL_SECONDS)
    await redisClient.expire(msgDayKey, TTL_SECONDS)
    await redisClient.zAdd("chats:contacts", { score: now, value: phone })
    await redisClient.zAdd(indexKey, { score: new Date(day).getTime(), value: day })
    await redisClient.expire(indexKey, TTL_SECONDS)
    return stored
}

/**
 * Records a message the app just sent, keyed by the wa_id Meta resolved the
 * recipient to (falling back to the number as given). Never throws — a
 * history write must not turn a delivered message into a reported failure.
 */
export async function recordOutboundMessage(sendResult: any, to: string, message: Omit<StoredChatMessage, "id" | "direction" | "timestamp">) {
    try {
        const id = sendResult?.messages?.[0]?.id
        if (!id) return undefined
        const phone = sendResult?.contacts?.[0]?.wa_id ?? (await resolveChatPhone(to))
        return await appendOutboundChatMessage(phone, { ...message, id, status: "sent" })
    } catch (error) {
        console.error(`Failed to record outbound WhatsApp message to ${to} in chat history:`, error)
        return undefined
    }
}

/** Meta's error message off a failed Cloud API call, or the thrown Error's message. */
export function describeSendError(error: unknown): string {
    const metaError = (error as any)?.error
    if (metaError) return metaError.error_data?.details || metaError.message || "WhatsApp rejected the message"
    return error instanceof Error ? error.message : "Failed to send"
}

/**
 * Records a send that WhatsApp rejected outright (so it never got a message
 * id), as a failed message with a local id — so it still shows in the chat
 * and can be retried. Never throws.
 */
export async function recordFailedOutboundMessage(to: string, message: Omit<StoredChatMessage, "id" | "direction" | "timestamp">, error: unknown) {
    try {
        return await appendOutboundChatMessage(await resolveChatPhone(to), {
            ...message,
            id: `failed-${randomUUID()}`,
            status: "failed",
            error: describeSendError(error),
        })
    } catch (storeError) {
        console.error(`Failed to record failed WhatsApp message to ${to} in chat history:`, storeError)
        return undefined
    }
}

/** One stored message by id (via the msgday index), or undefined once it has expired. */
export async function getChatMessage(phone: string, messageId: string): Promise<StoredChatMessage | undefined> {
    const day = await redisClient.hGet(`chats:${phone}:msgday`, messageId)
    if (!day) return undefined
    const raw = await redisClient.hGet(`chats:${phone}:${day}`, messageId)
    return raw ? (JSON.parse(raw) as StoredChatMessage) : undefined
}

/** Merges fields into one stored message, found via the msgday index. Returns the updated message, or undefined if it has expired. */
export async function updateChatMessage(phone: string, messageId: string, patch: Partial<StoredChatMessage>) {
    const day = await redisClient.hGet(`chats:${phone}:msgday`, messageId)
    if (!day) return undefined
    const key = `chats:${phone}:${day}`
    const raw = await redisClient.hGet(key, messageId)
    if (!raw) return undefined
    const updated = { ...JSON.parse(raw), ...patch }
    await redisClient.hSet(key, messageId, JSON.stringify(updated))
    return updated as StoredChatMessage
}

/** Removes one stored message from the conversation for good (both its day hash and the msgday index). */
export async function deleteChatMessage(phone: string, messageId: string) {
    const day = await redisClient.hGet(`chats:${phone}:msgday`, messageId)
    if (day) await redisClient.hDel(`chats:${phone}:${day}`, messageId)
    await redisClient.hDel(`chats:${phone}:msgday`, messageId)
}

/** A short plain-text rendering of a stored message, for previews and chat bubbles. */
export function describeChatMessage(message: StoredChatMessage): string {
    switch (message.type) {
        case "text":
            return message.text?.body ?? ""
        case "template":
            return message.summary ?? `Template: ${message.template?.name ?? ""}`
        case "image":
        case "video":
        case "audio":
        case "sticker":
        case "document": {
            const label = message.type === "document"
                ? message.document?.filename || "Document"
                : message.type === "audio" && message.audio?.voice
                    ? "Voice message"
                    : message.type.charAt(0).toUpperCase() + message.type.slice(1)
            const caption = message[message.type]?.caption
            return caption ? `[${label}] ${caption}` : `[${label}]`
        }
        case "location":
            return `[Location] ${message.location?.name ?? `${message.location?.latitude ?? ""}, ${message.location?.longitude ?? ""}`}`.trim()
        case "button":
            return message.button?.text ?? "[Button]"
        case "interactive":
            return message.interactive?.button_reply?.title ?? message.interactive?.list_reply?.title ?? "[Interactive]"
        case "contacts":
            return "[Contact card]"
        default:
            return `[${message.type ?? "Message"}]`
    }
}

/**
 * Read state for the app's own inbox (not WhatsApp's blue ticks, which are
 * about the customer reading our messages): when each chat was last opened
 * in the app, shared by every device. An inbound message newer than that is
 * unread.
 *   chats:read        hash  wa_id -> last opened (ms)
 *   chats:read:since  string   messages before this (ms) count as read —
 *                              set the first time unread counts are asked for,
 *                              so existing history doesn't all show up as unread
 */
const READ_KEY = "chats:read"
const READ_SINCE_KEY = "chats:read:since"
const DAY_MS = 24 * 60 * 60 * 1000

async function readSince(): Promise<number> {
    await redisClient.set(READ_SINCE_KEY, String(Date.now()), { NX: true })
    return Number(await redisClient.get(READ_SINCE_KEY)) || 0
}

/** Marks a chat as read up to now. */
export async function markChatRead(phone: string) {
    await redisClient.hSet(READ_KEY, phone, String(Date.now()))
}

/** Inbound messages newer than `readAt`, counting only the day hashes that could hold them. */
async function countInboundSince(phone: string, readAt: number): Promise<number> {
    // Day hashes are scored at UTC midnight of the day the message was stored.
    const days = await redisClient.zRangeByScore(`chats:${phone}:index`, readAt - DAY_MS, "+inf")
    let count = 0
    for (const day of days) {
        const hash = await redisClient.hGetAll(`chats:${phone}:${day}`)
        for (const raw of Object.values(hash)) {
            try {
                const message: StoredChatMessage = JSON.parse(raw)
                if (message.direction === "in" && message.timestamp > readAt) count++
            } catch {
                // ignore malformed entry
            }
        }
    }
    return count
}

/**
 * Unread inbound messages per chat (only chats with any), for the app's
 * badges. Chats with no activity since they were last read are skipped
 * without reading their messages.
 */
export async function getUnreadCounts(): Promise<Record<string, number>> {
    const [phones, markers, since] = await Promise.all([listChatPhones(), redisClient.hGetAll(READ_KEY), readSince()])
    const counts: Record<string, number> = {}
    await Promise.all(
        phones.map(async ({ phone, lastActivity }) => {
            const readAt = Math.max(Number(markers[phone]) || 0, since)
            if (lastActivity <= readAt) return
            const count = await countInboundSince(phone, readAt)
            if (count > 0) counts[phone] = count
        }),
    )
    return counts
}

/** Every stored WhatsApp profile name (wa_id → the name on their profile), written by the webhook Lambda. */
export async function getProfileNames(): Promise<Record<string, string>> {
    return redisClient.hGetAll("chats:profiles")
}

/** Remembers the name on a number's WhatsApp profile, same as the Lambda's saveProfileName. */
export async function saveProfileName(phone: string, name: string) {
    await redisClient.hSet("chats:profiles", phone, name)
}

/**
 * Contacts saved in the app for numbers that aren't any customer's own
 * phone — the WhatsApp tab's own contact list:
 *   chats:saved  hash  wa_id -> JSON { name } (a name given to the number)
 *                                or { customer_id, name? } (linked to a Zoho
 *                                customer, as the person `name` there)
 * Kept without a TTL, unlike the history, so a saved number stays listed.
 */
const SAVED_CONTACTS_KEY = "chats:saved"

export type SavedContact = { name: string } | { customer_id: string; name?: string }

function parseSavedContact(raw: string): SavedContact | undefined {
    try {
        const value = JSON.parse(raw)
        if (typeof value?.customer_id === "string" && value.customer_id) {
            const name = typeof value.name === "string" ? value.name.trim() : ""
            return { customer_id: value.customer_id, ...(name && { name }) }
        }
        if (typeof value?.name === "string" && value.name.trim()) return { name: value.name.trim() }
    } catch {
        // ignore malformed entry
    }
    return undefined
}

/** Every saved contact, by wa_id. */
export async function getSavedContacts(): Promise<Record<string, SavedContact>> {
    const saved: Record<string, SavedContact> = {}
    for (const [phone, raw] of Object.entries(await redisClient.hGetAll(SAVED_CONTACTS_KEY))) {
        const contact = parseSavedContact(raw)
        if (contact) saved[phone] = contact
    }
    return saved
}

/** Names a number, or links it to a customer (replacing whatever was saved for it). */
export async function saveContact(phone: string, contact: SavedContact) {
    await redisClient.hSet(SAVED_CONTACTS_KEY, phone, JSON.stringify(contact))
}

/** Forgets a saved contact; the number goes back to its WhatsApp profile name (or just the number). */
export async function removeSavedContact(phone: string) {
    await redisClient.hDel(SAVED_CONTACTS_KEY, phone)
}
