import type { Request, Response } from 'express';
import { ZohoGetCustomerById, ZohoGetCustomersCached, findCustomerByPhone, getContactAddress } from '../services/zoho/customers/index.js';
import {
    describeChatMessage,
    getChatMessages,
    getLastChatMessage,
    listChatPhones,
    toWaId,
    updateChatMessage,
    describeSendError,
    getUnreadCounts,
    markChatRead,
    getProfileNames,
    getSavedContacts,
    saveContact,
    removeSavedContact,
    deleteChatMessage,
    type SavedContact,
    type StoredChatMessage,
} from '../services/whatsapp/chatStore.js';
import { replyToWhatsAppMessage, sendWhatsAppMedia, sendWhatsAppTemplate, type WhatsAppMediaKind } from '../services/whatsapp/messages.js';
import { downloadWhatsAppMedia, uploadWhatsAppMedia } from '../services/whatsapp/client.js';
import {
    buildTemplateSend,
    createTemplate,
    deleteTemplate,
    findCopiedTemplate,
    findTemplate,
    listTemplates,
    renderTemplate,
    renderedTemplateText,
    uploadTemplateSample,
    type RenderedTemplate,
} from '../services/whatsapp/templates.js';
import { notificationTemplateNames } from '../services/whatsapp/notificationTemplates.js';
import { getDailyReportWhatsAppSettings } from '../services/dailyReport/whatsapp.js';
import { requireAccessToken } from '../utils/requireAccessToken.js';
import { getCache, setTTLCache } from '../utils/cache.js';
import { redisClient } from '../config/redis.js';
import { getTranscripts, transcribeVoiceNote, TranscriptionNotConfiguredError, type Transcript } from '../services/ai/index.js';

/** WhatsApp only accepts free-form (non-template) messages within 24h of the customer's last message. */
const REPLY_WINDOW_MS = 24 * 60 * 60 * 1000
const MAX_TEXT_LENGTH = 4096
const UNKNOWN_SENDER_NAME_TTL_SECONDS = 12 * 60 * 60
/** A message of ours that failed is kept this long, then deleted (it was never sent). */
const FAILED_KEEP_MS = 4 * 24 * 60 * 60 * 1000
/** A template still only "sent" (never delivered) this long after sending can be retried. */
const UNDELIVERED_RETRY_AFTER_MS = 60 * 60 * 1000

/**
 * Whether a stored template can be sent again from the chat: it failed, or
 * it has sat at "sent" without being delivered for a while — and it hasn't
 * already been retried. Needs the stored components to rebuild the send.
 */
function canRetry(message: StoredChatMessage) {
    // An ignored failure (see ignoreFailedWhatsAppMessages) is never offered again.
    if (message.direction !== "out" || message.type !== "template" || message.retried_at || message.ignored_at) return false
    if (!message.template?.name || !Array.isArray(message.template?.components)) return false
    if (message.status === "failed") return true
    return message.status === "sent" && Date.now() - message.timestamp > UNDELIVERED_RETRY_AFTER_MS
}

type ChatPreview = { text: string; timestamp: number; direction: "in" | "out" }

type ChatListEntry = {
    phone: string
    name: string
    /** "whatsapp": not a Zoho customer — `name` is the one on their WhatsApp profile. */
    name_source?: "whatsapp"
    customer_id?: string
    /** The customer's name, when `name` is a person under that customer — shown second, after the person's name. */
    customer_name?: string
    /** Saved in the app (see chats:saved): given a name, or linked to a customer. */
    saved?: "name" | "customer"
    /** From the customer's address, for grouping the list by city / district. */
    city?: string
    district?: string
    last_message?: ChatPreview
}

/** City and district off a Zoho contact's address custom field, omitting blanks. */
function locationOf(contact: any): { city?: string; district?: string } {
    const address = getContactAddress(contact)
    return {
        ...(address?.city && { city: address.city }),
        ...(address?.district && { district: address.district }),
    }
}

/** Last 9 digits — tolerates country-code / leading-zero differences, same as findCustomerByPhone. */
function phoneMatchKey(phone: string) {
    return toWaId(phone).replace(/^0/, "").slice(-9)
}

/** A Zoho contact person's full name. */
function personName(person: any): string {
    return `${person?.first_name ?? ""} ${person?.last_name ?? ""}`.trim()
}

/** The customer's contact person with this phone number, if any (needs a contact fetched by id — the list has no persons). */
function findPersonByPhone(customer: any, phone: string): any | undefined {
    const key = phoneMatchKey(phone)
    return (customer?.contact_persons ?? []).find((person: any) => {
        const candidate = person?.phone || person?.mobile
        return candidate && phoneMatchKey(candidate) === key
    })
}

function customerDisplayName(customer: any, phone: string) {
    return customer?.contact_name || customer?.company_name || `+${phone}`
}

/**
 * A number belonging to a customer: named after the person when known, with
 * the customer's name as the secondary label; otherwise the customer's name.
 */
function customerChatEntry(phone: string, customer: any, person?: string): ChatListEntry {
    const customerName = customerDisplayName(customer, phone)
    return {
        phone,
        name: person || customerName,
        ...(person && { customer_name: customerName }),
        customer_id: String(customer.contact_id),
        ...locationOf(customer),
    }
}

function toPreview(message: StoredChatMessage | undefined): ChatPreview | undefined {
    if (!message) return undefined
    return { text: describeChatMessage(message), timestamp: message.timestamp, direction: message.direction }
}

const MEDIA_TYPES = ["image", "audio", "video", "document", "sticker"]

/** The media payload (id, mime_type, caption, filename, ...) on a media message, if any. */
function getMedia(message: StoredChatMessage): { id?: string; mime_type?: string; caption?: string; filename?: string; voice?: boolean } | undefined {
    return MEDIA_TYPES.includes(message.type) ? message[message.type] : undefined
}

/**
 * A template message as the recipient sees it: rendered when it was sent,
 * or — for messages stored before that — from the app's copy of the
 * template list. Undefined if the template isn't known.
 */
function templateView(message: StoredChatMessage): RenderedTemplate | undefined {
    if (message.type !== "template") return undefined
    if (message.rendered) return message.rendered
    const { name, language, components } = message.template ?? {}
    const template = name && language ? findCopiedTemplate(name, language) : undefined
    return template && Array.isArray(components) ? renderTemplate(template, components) : undefined
}

/** Makes sure the template copy has every template these messages were sent with, if it can (at most one fetch). */
async function loadTemplatesFor(messages: StoredChatMessage[]) {
    const missing = messages.find(
        (m) => m.type === "template" && !m.rendered && m.template?.name && !findCopiedTemplate(m.template.name, m.template.language),
    )
    if (!missing) return
    try {
        await findTemplate(missing.template.name, missing.template.language)
    } catch (error) {
        console.error('Failed to load WhatsApp templates to show sent ones:', error)
    }
}

function toMessageView(message: StoredChatMessage, transcript?: Transcript) {
    const media = getMedia(message)
    const template = templateView(message)
    return {
        id: message.id,
        direction: message.direction,
        timestamp: message.timestamp,
        type: message.type,
        // Media bubbles render the file itself, so their text is just the caption.
        text: media ? media.caption ?? "" : template ? renderedTemplateText(template) : describeChatMessage(message),
        ...(template && { template }),
        ...(media?.id && {
            media: {
                mime_type: media.mime_type,
                ...(media.filename && { filename: media.filename }),
                ...(media.voice && { voice: true }),
            },
        }),
        ...(message.status && { status: message.status }),
        ...(message.error && { error: message.error }),
        ...(message.reaction && { reaction: message.reaction }),
        // A voice note's transcript, once someone has asked for it (services/ai).
        ...(transcript && { transcript }),
        // The message this one replies to (set by WhatsApp on inbound replies, and by us on ours).
        ...(message.context?.id && { reply_to: String(message.context.id) }),
        can_retry: canRetry(message),
    }
}

/**
 * A reply's target, if one was given: must be a message in this
 * conversation that WhatsApp knows (not one that failed before it got an id).
 */
function readReplyTo(value: unknown, conversation: Awaited<ReturnType<typeof buildConversation>>) {
    const replyTo = typeof value === "string" ? value.trim() : ""
    if (!replyTo) return undefined
    if (replyTo.startsWith("failed-") || !conversation.messages.some((m) => m.id === replyTo))
        throw new Error("The message you're replying to isn't available any more")
    return replyTo
}

/** Phone path params are wa_ids: digits only. */
function readPhoneParam(req: Request) {
    const phone = toWaId(String(req.params.phone ?? ""))
    if (phone.length < 7) throw new Error("A valid phone number is required")
    return phone
}

/** Names a chat whose number isn't any customer's main phone (e.g. a secondary contact person), cached per number. */
type ResolvedSender = { name: string; customer_name?: string; customer_id?: string; city?: string; district?: string }

async function resolveUnknownSender(accessToken: string, phone: string): Promise<ResolvedSender> {
    const cacheKey = `wa-chat-sender:v2:${phone}`
    const cached = getCache(cacheKey)
    if (cached) return cached

    let resolved: ResolvedSender = { name: `+${phone}` }
    try {
        const match = await findCustomerByPhone(accessToken, phone)
        if (match) {
            const { phone: _phone, ...entry } = customerChatEntry(phone, match.contact, personName(match.contactPerson))
            resolved = entry
        }
    } catch (error) {
        console.error(`Failed to resolve WhatsApp sender ${phone} to a customer:`, error)
        return resolved
    }
    setTTLCache(cacheKey, resolved, UNKNOWN_SENDER_NAME_TTL_SECONDS)
    return resolved
}

/**
 * Every customer with a phone number on file, plus any other number with
 * stored WhatsApp history, like a messaging app's chat list: conversations
 * with history first (most recent first), then the rest alphabetically.
 * Customers are matched to stored conversations by phone number.
 */
export async function getWhatsAppChats(req: Request, res: Response) {
    try {
        const access_token = requireAccessToken(req, "A problem occured loading WhatsApp chats")

        const [customers, chatPhones] = await Promise.all([
            ZohoGetCustomersCached(access_token) as Promise<any[]>,
            // Without history (Redis down), still list the customers.
            listChatPhones().catch((error) => {
                console.error('Failed to read WhatsApp chat history:', error)
                return [] as Awaited<ReturnType<typeof listChatPhones>>
            }),
        ])

        // A customer's number can have more than one stored history (e.g. a
        // failed send recorded under the number as Zoho has it, beside the
        // customer's real WhatsApp id): use the most recently active one, so
        // their newest messages show. chatPhones is newest first.
        const chatByMatchKey = new Map<string, string>()
        for (const { phone } of chatPhones) {
            const key = phoneMatchKey(phone)
            if (!chatByMatchKey.has(key)) chatByMatchKey.set(key, phone)
        }
        const matchedChatPhones = new Set<string>()
        const customerPhoneKeys = new Set<string>()
        const entries: ChatListEntry[] = []

        for (const customer of customers) {
            const rawPhone = customer?.mobile || customer?.phone
            if (!rawPhone) continue
            customerPhoneKeys.add(phoneMatchKey(rawPhone))
            const chatPhone = chatByMatchKey.get(phoneMatchKey(rawPhone))
            if (!chatPhone && customer.status && customer.status !== "active") continue
            if (chatPhone) matchedChatPhones.add(chatPhone)
            entries.push({
                phone: chatPhone ?? toWaId(rawPhone),
                name: customer.contact_name || customer.company_name || rawPhone,
                customer_id: String(customer.contact_id),
                ...locationOf(customer),
            })
        }

        // For numbers no customer has: contacts saved in the app (listed even
        // once their history has expired), else the name on their WhatsApp profile.
        const [savedContacts, profileNames] = await Promise.all([
            getSavedContacts().catch((error) => {
                console.error('Failed to read saved WhatsApp contacts:', error)
                return {} as Record<string, SavedContact>
            }),
            getProfileNames().catch((error) => {
                console.error('Failed to read WhatsApp profile names:', error)
                return {} as Record<string, string>
            }),
        ])
        const customersById = new Map(customers.map((customer) => [String(customer.contact_id), customer]))
        const otherPhones = new Set([...chatPhones.map((c) => c.phone), ...Object.keys(savedContacts)])
        for (const phone of otherPhones) {
            if (matchedChatPhones.has(phone) || customerPhoneKeys.has(phoneMatchKey(phone))) continue
            const saved = savedContacts[phone]
            const linked = saved && "customer_id" in saved ? customersById.get(saved.customer_id) : undefined
            if (linked) {
                entries.push({ ...customerChatEntry(phone, linked, saved?.name), saved: "customer" })
                continue
            }
            if (saved && !("customer_id" in saved)) {
                entries.push({ phone, name: saved.name, saved: "name" })
                continue
            }
            const sender = await resolveUnknownSender(access_token, phone)
            const profileName = profileNames[phone]?.trim()
            entries.push(
                !sender.customer_id && profileName
                    ? { phone, ...sender, name: profileName, name_source: "whatsapp" }
                    : { phone, ...sender },
            )
        }

        const withHistory = new Set(chatPhones.map((c) => c.phone))
        await Promise.all(
            entries
                .filter((entry) => withHistory.has(entry.phone))
                .map(async (entry) => {
                    const preview = toPreview(await getLastChatMessage(entry.phone))
                    if (preview) entry.last_message = preview
                }),
        )

        entries.sort((a, b) => {
            const at = a.last_message?.timestamp ?? 0
            const bt = b.last_message?.timestamp ?? 0
            if (at !== bt) return bt - at
            return a.name.localeCompare(b.name)
        })

        res.status(200).json({ chats: entries })
    } catch (error) {
        console.error('Error loading WhatsApp chats:', error);
        res.status(500).json({ error: error instanceof Error ? error.message : 'Failed to load WhatsApp chats' });
    }
}

const MAX_SAVED_NAME_LENGTH = 100

/** Refuses numbers that are already a customer's own (main) phone — those are listed as that customer anyway. */
function assertNotCustomerPhone(customers: any[], phone: string) {
    if (customers.some((c) => (c?.mobile || c?.phone) && phoneMatchKey(c.mobile || c.phone) === phoneMatchKey(phone)))
        throw new Error("This number is already a customer's phone number")
}

/**
 * Before linking a number to a customer: whether it's already one of that
 * customer's contact persons, and under what name.
 */
export async function lookupWhatsAppContact(req: Request, res: Response) {
    try {
        const access_token = requireAccessToken(req, "A problem occured looking up the contact")
        const phone = readPhoneParam(req)
        const customerId = typeof req.query.customer_id === "string" ? req.query.customer_id.trim() : ""
        if (!customerId) throw new Error("Pick a customer")
        const customer = await ZohoGetCustomerById(access_token, customerId)
        if (!customer) throw new Error("Customer not found")
        const person = findPersonByPhone(customer, phone)
        res.status(200).json({
            customer_name: customerDisplayName(customer, phone),
            contact: person ? { contact_person_id: String(person.contact_person_id), name: personName(person) || null } : null,
        })
    } catch (error) {
        console.error('Error looking up WhatsApp contact:', error);
        res.status(400).json({ error: error instanceof Error ? error.message : 'Failed to look up contact' });
    }
}

/**
 * Saves a number to the app's contact list: `{ name }` names it, or
 * `{ customer_id, name? }` links it to a Zoho customer — as the contact
 * person with this number if the customer has one (their name wins), else
 * as the optional `name` given. Only for numbers that aren't already a
 * customer's own phone. Resolves to the number's updated chat-list entry.
 */
export async function saveWhatsAppContact(req: Request, res: Response) {
    try {
        const access_token = requireAccessToken(req, "A problem occured saving the contact")
        const phone = readPhoneParam(req)
        const customers: any[] = await ZohoGetCustomersCached(access_token)
        assertNotCustomerPhone(customers, phone)

        const customerId = typeof req.body?.customer_id === "string" ? req.body.customer_id.trim() : ""
        const name = typeof req.body?.name === "string" ? req.body.name.trim() : ""
        if (name.length > MAX_SAVED_NAME_LENGTH) throw new Error(`Names are limited to ${MAX_SAVED_NAME_LENGTH} characters`)
        let entry: ChatListEntry
        if (customerId) {
            if (!customers.some((c) => String(c.contact_id) === customerId)) throw new Error("Customer not found")
            const customer = await ZohoGetCustomerById(access_token, customerId)
            const person = personName(findPersonByPhone(customer, phone)) || name
            await saveContact(phone, { customer_id: customerId, ...(person && { name: person }) })
            entry = { ...customerChatEntry(phone, customer, person), saved: "customer" }
        } else {
            if (!name) throw new Error("Enter a name, or pick a customer")
            await saveContact(phone, { name })
            entry = { phone, name, saved: "name" }
        }
        res.status(200).json({ chat: entry })
    } catch (error) {
        console.error('Error saving WhatsApp contact:', error);
        res.status(400).json({ error: error instanceof Error ? error.message : 'Failed to save contact' });
    }
}

/** Removes a number from the app's contact list (its name or customer link). */
export async function removeWhatsAppContact(req: Request, res: Response) {
    try {
        const phone = readPhoneParam(req)
        await removeSavedContact(phone)
        res.status(200).json({ ok: true })
    } catch (error) {
        console.error('Error removing WhatsApp contact:', error);
        res.status(400).json({ error: error instanceof Error ? error.message : 'Failed to remove contact' });
    }
}

/** Builds the chat-history response: messages oldest first, and whether a free-form reply is currently allowed. */
/**
 * A number's stored messages, with failed messages of ours older than
 * FAILED_KEEP_MS deleted for good on the way — they never reached the
 * customer, so they stop being offered for resending (and leave the chat)
 * after a few days instead of lasting the history's full 7.
 */
async function getChatMessagesDroppingOldFailures(phone: string) {
    const messages = await getChatMessages(phone)
    const cutoff = Date.now() - FAILED_KEEP_MS
    const expired = messages.filter((m) => m.direction === "out" && m.status === "failed" && m.timestamp < cutoff)
    if (expired.length === 0) return messages
    try {
        for (const message of expired) await deleteChatMessage(phone, message.id)
        console.log(`WhatsApp: deleted ${expired.length} failed message(s) older than 4 days for ${phone}: ${expired.map((m) => m.id).join(", ")}`)
    } catch (error) {
        console.error(`Failed to delete old failed WhatsApp messages for ${phone}:`, error)
    }
    const expiredIds = new Set(expired.map((m) => m.id))
    return messages.filter((m) => !expiredIds.has(m.id))
}

async function buildConversation(phone: string) {
    const messages = await getChatMessagesDroppingOldFailures(phone)
    await loadTemplatesFor(messages)
    const transcripts = await getTranscripts(messages.filter((m) => m.type === "audio").map((m) => m.id))
    const lastInbound = [...messages].reverse().find((m) => m.direction === "in")
    const windowExpiresAt = lastInbound ? lastInbound.timestamp + REPLY_WINDOW_MS : undefined
    return {
        messages: messages.map((m) => toMessageView(m, transcripts[m.id])),
        can_reply: !!windowExpiresAt && windowExpiresAt > Date.now(),
        ...(windowExpiresAt && { reply_window_expires_at: windowExpiresAt }),
    }
}

/** One conversation's stored history (kept for 7 days). */
export async function getWhatsAppChatMessages(req: Request, res: Response) {
    try {
        const phone = readPhoneParam(req)
        res.status(200).json(await buildConversation(phone))
    } catch (error) {
        console.error('Error loading WhatsApp conversation:', error);
        res.status(400).json({ error: error instanceof Error ? error.message : 'Failed to load conversation' });
    }
}

/**
 * Sends a free-text WhatsApp message. Only allowed to a number that has
 * messaged us within the last 24 hours — WhatsApp rejects free-form messages
 * outside that window anyway, and checking it here means this endpoint can
 * only ever answer someone who wrote in, never start a conversation with an
 * arbitrary number.
 */
export async function sendWhatsAppChatMessage(req: Request, res: Response) {
    try {
        const phone = readPhoneParam(req)
        const text = typeof req.body?.text === "string" ? req.body.text.trim() : ""
        if (!text) throw new Error("Message text is required")
        if (text.length > MAX_TEXT_LENGTH) throw new Error(`Messages are limited to ${MAX_TEXT_LENGTH} characters`)

        const conversation = await buildConversation(phone)
        if (!conversation.can_reply)
            throw new Error("WhatsApp only allows replies within 24 hours of the customer's last message")
        const replyTo = readReplyTo(req.body?.reply_to, conversation)

        await replyToWhatsAppMessage(phone, text, replyTo)
        res.status(201).json(await buildConversation(phone))
    } catch (error) {
        console.error('Error sending WhatsApp chat message:', error);
        res.status(400).json({ error: describeSendError(error) });
    }
}

/**
 * Sends a stored template message again — the same template, language and
 * parameters — when it failed or was never delivered. Template messages are
 * allowed outside the 24-hour window, and this only ever repeats what was
 * already sent to this same number. The new attempt is recorded as its own
 * message (with its own status); the original is marked as retried.
 */
export async function retryWhatsAppChatMessage(req: Request, res: Response) {
    try {
        const phone = readPhoneParam(req)
        const messageId = String(req.params.messageId ?? "")
        const original = (await getChatMessages(phone)).find((m) => m.id === messageId)
        if (!original) throw new Error("Message not found (history is kept for 7 days)")
        if (!canRetry(original)) throw new Error("This message can't be sent again")

        try {
            if (!(await resendStoredTemplate(phone, original))) throw new Error("This message is already being sent again")
        } catch (sendError) {
            // Already recorded as a new failed message (with its own retry);
            // report the reason, but the conversation below shows it too.
            const conversation = await buildConversation(phone)
            res.status(502).json({ error: describeSendError(sendError), ...conversation })
            return
        }
        res.status(201).json(await buildConversation(phone))
    } catch (error) {
        console.error('Error retrying WhatsApp message:', error);
        res.status(400).json({ error: error instanceof Error ? error.message : 'Failed to retry message' });
    }
}

/** How many times a message is tried in all (the first send included) before the failed-messages prompt stops offering it. */
const MAX_SEND_ATTEMPTS = 3

/**
 * Sends a stored template again, exactly as it was (see
 * retryWhatsAppChatMessage). Claimed first, so each message is only ever
 * resent once — even with two devices resending at the same moment — and
 * marked retried before sending. The new attempt is recorded as its own
 * message, carrying its attempt number. Returns false when it was already
 * claimed; throws when WhatsApp refuses the resend.
 */
async function resendStoredTemplate(phone: string, original: StoredChatMessage): Promise<boolean> {
    const claimed = await redisClient.set(`whatsapp:resent:${original.id}`, "1", { NX: true, EX: 8 * 24 * 60 * 60 })
    if (!claimed) return false
    await updateChatMessage(phone, original.id, { retried_at: Date.now() })
    await sendWhatsAppTemplate(
        phone,
        original.template.name,
        original.template.components,
        original.template.language,
        original.summary,
        { attempt: (Number(original.attempt) || 1) + 1 },
    )
    return true
}

/** A failed template the failed-messages prompt offers to resend: never retried yet, and not tried MAX_SEND_ATTEMPTS times already. */
function isResendable(message: StoredChatMessage) {
    return message.status === "failed" && canRetry(message) && (Number(message.attempt) || 1) < MAX_SEND_ATTEMPTS
}

async function failedMessages(): Promise<{ phone: string; message: StoredChatMessage }[]> {
    const phones = await listChatPhones()
    const perPhone = await Promise.all(
        phones.map(async ({ phone }) =>
            (await getChatMessagesDroppingOldFailures(phone)).filter(isResendable).map((message) => ({ phone, message })),
        ),
    )
    return perPhone.flat().sort((a, b) => a.message.timestamp - b.message.timestamp)
}

/**
 * Template messages that failed in the last 4 days (older ones are deleted,
 * see FAILED_KEEP_MS) and can be resent — for the prompt the WhatsApp tab shows on opening.
 */
export async function listFailedWhatsAppMessages(_req: Request, res: Response) {
    try {
        const failed = await failedMessages()
        res.status(200).json({
            messages: failed.map(({ phone, message }) => ({
                phone,
                id: message.id,
                summary: message.summary ?? message.template?.name ?? "",
                error: message.error ?? null,
                timestamp: message.timestamp,
            })),
        })
    } catch (error) {
        console.error('Error listing failed WhatsApp messages:', error);
        res.status(500).json({ error: error instanceof Error ? error.message : 'Failed to list failed messages' });
    }
}

/**
 * Resends every failed message the prompt offered (body `messages`: [{ phone,
 * id }]), one after another, each re-checked first: one already resent (from
 * this prompt, the chat, or another device) is skipped, never sent twice.
 * Answers how many went, how many were skipped, and which failed again (with
 * WhatsApp's reason) — those are recorded as new failed messages.
 */
export async function resendFailedWhatsAppMessages(req: Request, res: Response) {
    try {
        const requested: { phone: string; id: string }[] = Array.isArray(req.body?.messages) ? req.body.messages : []
        if (requested.length === 0) throw new Error("messages (non-empty array) is required")
        const wanted = new Set(requested.map((entry) => `${toWaId(String(entry.phone))}:${String(entry.id)}`))
        const failed = (await failedMessages()).filter(({ phone, message }) => wanted.has(`${phone}:${message.id}`))

        let sent = 0
        const failedAgain: { phone: string; id: string; error: string }[] = []
        for (const { phone, message } of failed) {
            try {
                if (await resendStoredTemplate(phone, message)) sent++
            } catch (sendError) {
                failedAgain.push({ phone, id: message.id, error: describeSendError(sendError) })
            }
        }
        res.status(200).json({ sent, skipped: requested.length - sent - failedAgain.length, failed: failedAgain })
    } catch (error) {
        console.error('Error resending failed WhatsApp messages:', error);
        res.status(400).json({ error: error instanceof Error ? error.message : 'Failed to resend messages' });
    }
}

/** What a request to ignore failed messages must carry, so nothing is ignored by a stray or mistaken call. */
const IGNORE_CONFIRMATION = "ignore"

/**
 * Forgets failed messages for good (body `messages`: [{ phone, id }], and
 * `confirm: "ignore"`): each is marked ignored, so it leaves the failed list
 * and the prompt, and can't be resent — from the prompt or from the chat. It
 * stays in the conversation's history, marked failed. Only the messages
 * named are ignored, and only while they're still in the failed list (one
 * resent meanwhile is skipped); one that fails later isn't affected. Can't
 * be undone. Answers how many were ignored.
 */
export async function ignoreFailedWhatsAppMessages(req: Request, res: Response) {
    try {
        if (req.body?.confirm !== IGNORE_CONFIRMATION) throw new Error('Ignoring failed messages needs confirm: "ignore"')
        const requested: { phone: string; id: string }[] = Array.isArray(req.body?.messages) ? req.body.messages : []
        if (requested.length === 0) throw new Error("messages (non-empty array) is required")
        const wanted = new Set(requested.map((entry) => `${toWaId(String(entry.phone))}:${String(entry.id)}`))
        const failed = (await failedMessages()).filter(({ phone, message }) => wanted.has(`${phone}:${message.id}`))

        const ignoredAt = Date.now()
        for (const { phone, message } of failed) await updateChatMessage(phone, message.id, { ignored_at: ignoredAt })
        console.log(`WhatsApp: ${failed.length} failed message(s) ignored: ${failed.map(({ phone, message }) => `${phone}:${message.id}`).join(", ")}`)
        res.status(200).json({ ignored: failed.length, skipped: requested.length - failed.length })
    } catch (error) {
        console.error('Error ignoring failed WhatsApp messages:', error);
        res.status(400).json({ error: error instanceof Error ? error.message : 'Failed to ignore messages' });
    }
}

/** Largest upload accepted (WhatsApp's own limit for audio and video; images are capped lower below). */
export const MAX_MEDIA_BYTES = 16 * 1024 * 1024
const MAX_IMAGE_BYTES = 5 * 1024 * 1024
const IMAGE_TYPES = ["image/jpeg", "image/png"]
const AUDIO_TYPES = ["audio/ogg", "audio/mpeg", "audio/mp4", "audio/aac", "audio/amr"]
const VIDEO_TYPES = ["video/mp4", "video/3gpp"]

/** Picks how WhatsApp should show a file; anything it can't show inline goes as a document. */
function mediaKindFor(mimeType: string, size: number): WhatsAppMediaKind {
    if (IMAGE_TYPES.includes(mimeType) && size <= MAX_IMAGE_BYTES) return "image"
    if (AUDIO_TYPES.includes(mimeType)) return "audio"
    if (VIDEO_TYPES.includes(mimeType)) return "video"
    return "document"
}

/**
 * Sends a file (image, video, voice note, or any other file as a document)
 * as a reply. The body is the raw file bytes (sent as
 * application/octet-stream); its type, name and optional caption come in the
 * X-File-Type / X-File-Name headers and the `caption` query param. Same
 * 24-hour rule as text replies.
 */
export async function sendWhatsAppChatMedia(req: Request, res: Response) {
    try {
        const phone = readPhoneParam(req)
        const file = req.body
        if (!Buffer.isBuffer(file) || file.length === 0) throw new Error("No file received")
        if (file.length > MAX_MEDIA_BYTES) throw new Error("Files are limited to 16 MB")

        const mimeType = String(req.get("X-File-Type") || "application/octet-stream").split(";")[0]!.trim().toLowerCase()
        const filename = decodeURIComponent(String(req.get("X-File-Name") || "file")).slice(0, 200)
        const caption = typeof req.query.caption === "string" ? req.query.caption.trim().slice(0, 1024) : ""
        const voice = req.query.voice === "1" && mimeType === "audio/ogg"

        const conversation = await buildConversation(phone)
        if (!conversation.can_reply)
            throw new Error("WhatsApp only allows replies within 24 hours of the customer's last message")
        const replyTo = readReplyTo(req.query.reply_to, conversation)

        const kind = mediaKindFor(mimeType, file.length)
        await sendWhatsAppMedia(phone, kind, file, mimeType, { filename, ...(caption && { caption }), voice, ...(replyTo && { replyTo }) })
        res.status(201).json(await buildConversation(phone))
    } catch (error) {
        console.error('Error sending WhatsApp media:', error);
        res.status(400).json({ error: describeSendError(error) });
    }
}

/**
 * Streams a stored message's image/voice note/file, downloaded from WhatsApp.
 * Only media referenced by this conversation's own history can be fetched.
 */
export async function getWhatsAppChatMedia(req: Request, res: Response) {
    try {
        const phone = readPhoneParam(req)
        const messageId = String(req.params.messageId ?? "")
        const message = (await getChatMessages(phone)).find((m) => m.id === messageId)
        const mediaId = message ? getMedia(message)?.id : undefined
        if (!mediaId) {
            res.status(404).json({ error: "Media not found" })
            return
        }

        const { buffer, mimeType } = await downloadWhatsAppMedia(mediaId)
        res.set("Content-Type", mimeType || "application/octet-stream")
        res.set("Cache-Control", "private, max-age=86400")
        res.send(buffer)
    } catch (error) {
        console.error('Error downloading WhatsApp media:', error);
        res.status(502).json({ error: describeSendError(error) });
    }
}

/**
 * Transcribes a voice note in this chat with ElevenLabs, on request (the
 * Transcribe button under it), and returns the transcript. Done once per
 * voice note: asking again returns the saved one.
 */
export async function transcribeWhatsAppVoiceNote(req: Request, res: Response) {
    try {
        const accessToken = requireAccessToken(req, "A problem occured transcribing the voice note")
        const phone = readPhoneParam(req)
        const messageId = String(req.params.messageId ?? "")
        const message = (await getChatMessages(phone)).find((m) => m.id === messageId)
        const mediaId = message?.type === "audio" ? getMedia(message)?.id : undefined
        if (!message || !mediaId) {
            res.status(404).json({ error: "Voice note not found (history is kept for 7 days)" })
            return
        }

        res.status(200).json({ transcript: await transcribeVoiceNote(accessToken, phone, messageId, mediaId) })
    } catch (error) {
        console.error('Error transcribing WhatsApp voice note:', error);
        const notConfigured = error instanceof TranscriptionNotConfiguredError
        res.status(notConfigured ? 503 : 502).json({ error: error instanceof Error ? error.message : 'Failed to transcribe the voice note' });
    }
}

/** Unread inbound message counts for the app's badges: the total, and per chat (only chats with any). */
export async function getWhatsAppUnread(req: Request, res: Response) {
    try {
        const chats = await getUnreadCounts()
        const total = Object.values(chats).reduce((sum, count) => sum + count, 0)
        res.status(200).json({ total, chats })
    } catch (error) {
        console.error('Error loading WhatsApp unread counts:', error);
        res.status(500).json({ error: error instanceof Error ? error.message : 'Failed to load unread counts' });
    }
}

/** Marks a chat as read (it was just opened, or new messages were shown in it). */
export async function markWhatsAppChatRead(req: Request, res: Response) {
    try {
        const phone = readPhoneParam(req)
        await markChatRead(phone)
        res.status(200).json({ ok: true })
    } catch (error) {
        console.error('Error marking WhatsApp chat read:', error);
        res.status(400).json({ error: error instanceof Error ? error.message : 'Failed to mark chat as read' });
    }
}

/** Every message template on the WhatsApp Business Account, with its review status. `?refresh=1` skips the short cache. */
export async function getWhatsAppTemplates(req: Request, res: Response) {
    try {
        const templates = await listTemplates(req.query.refresh === "1")
        res.status(200).json({ templates })
    } catch (error) {
        console.error('Error loading WhatsApp templates:', error);
        res.status(502).json({ error: describeSendError(error) });
    }
}

/** Submits a new message template for Meta's review (it can be sent once approved). */
export async function createWhatsAppTemplate(req: Request, res: Response) {
    try {
        const created = await createTemplate(req.body)
        res.status(201).json(created)
    } catch (error) {
        console.error('Error creating WhatsApp template:', error);
        res.status(400).json({ error: describeSendError(error) });
    }
}

/** Deletes a message template from the WhatsApp Business Account. */
export async function deleteWhatsAppTemplate(req: Request, res: Response) {
    try {
        // Templates in use — by a notification or the daily report — can't be deleted.
        const protectedNames = await notificationTemplateNames()
        const dailyReportTemplate = (await getDailyReportWhatsAppSettings()).template
        if (dailyReportTemplate) protectedNames.add(dailyReportTemplate.name)
        await deleteTemplate(String(req.params.id ?? ""), protectedNames)
        res.status(200).json({ ok: true })
    } catch (error) {
        console.error('Error deleting WhatsApp template:', error);
        res.status(400).json({ error: describeSendError(error) });
    }
}

/**
 * Sends an approved template to a contact, with its variables filled in.
 * Unlike free-text replies this works outside the 24-hour window — that's
 * what templates are for — so it can start a conversation.
 */
export async function sendWhatsAppChatTemplate(req: Request, res: Response) {
    try {
        const phone = readPhoneParam(req)
        const name = String(req.body?.name ?? "")
        const language = String(req.body?.language ?? "")
        const template = (await listTemplates()).find((t) => t.name === name && t.language === language)
        if (!template) throw new Error("Template not found")
        const { components, summary } = buildTemplateSend(template, req.body?.values ?? {})

        try {
            await sendWhatsAppTemplate(phone, template.name, components, template.language, summary)
        } catch (sendError) {
            // Recorded as a failed message (with a retry) — show it along with the reason.
            const conversation = await buildConversation(phone)
            res.status(502).json({ error: describeSendError(sendError), ...conversation })
            return
        }
        res.status(201).json(await buildConversation(phone))
    } catch (error) {
        console.error('Error sending WhatsApp template:', error);
        res.status(400).json({ error: error instanceof Error ? error.message : 'Failed to send template' });
    }
}

/** The uploaded file's type and name, from the X-File-Type / X-File-Name headers (raw-bytes uploads). */
function readUpload(req: Request) {
    const file = req.body
    if (!Buffer.isBuffer(file) || file.length === 0) throw new Error("No file received")
    if (file.length > MAX_MEDIA_BYTES) throw new Error("Files are limited to 16 MB")
    const mimeType = String(req.get("X-File-Type") || "application/octet-stream").split(";")[0]!.trim().toLowerCase()
    const filename = decodeURIComponent(String(req.get("X-File-Name") || "file")).slice(0, 200)
    return { file, mimeType, filename }
}

/**
 * Uploads the sample file for a new template's file header (`?format=` IMAGE,
 * VIDEO or DOCUMENT); returns the handle to create the template with.
 */
export async function uploadWhatsAppTemplateSample(req: Request, res: Response) {
    try {
        const { file, mimeType, filename } = readUpload(req)
        const handle = await uploadTemplateSample(String(req.query.format ?? ""), file, filename, mimeType)
        res.status(201).json({ handle })
    } catch (error) {
        console.error('Error uploading WhatsApp template sample:', error);
        res.status(400).json({ error: describeSendError(error) });
    }
}

/** Uploads the file to send in a template's file header; returns its media id for the send. */
export async function uploadWhatsAppTemplateMedia(req: Request, res: Response) {
    try {
        const { file, mimeType, filename } = readUpload(req)
        const id = await uploadWhatsAppMedia(file, filename, mimeType)
        res.status(201).json({ id, filename })
    } catch (error) {
        console.error('Error uploading WhatsApp template file:', error);
        res.status(400).json({ error: describeSendError(error) });
    }
}
