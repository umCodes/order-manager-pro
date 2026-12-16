import { parseWebhookBody, extractMessages, extractStatuses, extractContacts } from "./parseWebhookBody.mjs";
import { detectLanguage } from "../language/detectLanguage.mjs";
import { getContactNotice } from "../messages/contactNotice.mjs";
import { markNotifiedIfFirstTime } from "../state/notifiedStore.mjs";
import { appendChatMessage, applyChatStatus, applyChatReaction, saveProfileName } from "../state/chatStore.mjs";
import { replyToWhatsAppMessage, sendContactCard } from "../services/whatsapp/client.mjs";
import { notifyByEmail } from "./notifyByEmail.mjs";

function messageText(message) {
    return message?.text?.body ?? "";
}

async function notifyOnce(message) {
    const language = detectLanguage(messageText(message));
    console.log(`Detected language "${language}" for message ${message.id}`);

    const isFirstTime = await markNotifiedIfFirstTime(message.from, language);
    if (!isFirstTime) {
        console.log(`Already notified ${message.from} in "${language}" within the last 24h, skipping`);
        return;
    }

    const supportNumber = process.env.WA_SUPPORT_NUMBER;
    await replyToWhatsAppMessage(message.from, getContactNotice(language));
    await sendContactCard(message.from, "Umer", supportNumber);
}

/** Parses an inbound webhook POST body: saves every message to the chat history, emails a notification for it, and sends the once-per-language contact notice to each sender. */
export async function handleIncomingMessages(event) {
    let body;
    try {
        body = parseWebhookBody(event);
    } catch (error) {
        console.error("Error parsing webhook body:", error);
        return;
    }

    const messages = extractMessages(body);
    const statuses = extractStatuses(body);
    console.log(`Found ${messages.length} message(s), ${statuses.length} status update(s)`);

    const receivedAt = Date.now();
    const profileNames = new Map();
    for (const { waId, name } of extractContacts(body)) {
        profileNames.set(waId, name);
        try {
            await saveProfileName(waId, name);
        } catch (error) {
            console.error(`Error saving WhatsApp profile name for ${waId}:`, error);
        }
    }

    for (const message of messages) {
        if (message?.type === "reaction") {
            try {
                await applyChatReaction(message.from, message.reaction?.message_id, message.reaction?.emoji);
            } catch (error) {
                console.error(`Error applying reaction for message ${message?.id}:`, error);
            }
            continue;
        }

        // Saved first, before the slower email and auto-reply: the app's
        // Messages page reads only this, so a timeout or error further on
        // must not leave a message that was emailed but never saved.
        try {
            const timestamp = message.timestamp ? Number(message.timestamp) * 1000 : Date.now();
            await appendChatMessage(message.from, { ...message, direction: "in", timestamp });
        } catch (error) {
            console.error(`Error persisting chat message ${message?.id}:`, error);
        }

        try {
            await notifyByEmail(message, { profileName: profileNames.get(String(message.from)), receivedAt });
        } catch (error) {
            console.error(`Error emailing notification for message ${message?.id}:`, error);
        }

        try {
            await notifyOnce(message);
        } catch (error) {
            console.error(`Error handling message ${message?.id}:`, error);
        }
    }

    for (const status of statuses) {
        try {
            const error = status.errors?.[0];
            const reason = error?.error_data?.details || error?.message || error?.title;
            await applyChatStatus(status.recipient_id, status.id, status.status, reason);
        } catch (error) {
            console.error(`Error applying status update for message ${status?.id}:`, error);
        }
    }
}
