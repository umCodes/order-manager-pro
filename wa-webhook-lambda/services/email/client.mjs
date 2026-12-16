import { Resend } from "resend";

let client;

function getResendClient() {
    if (!client) client = new Resend(process.env.RESEND_API_KEY);
    return client;
}

/**
 * The sender, with `fromName` as its display name ("WhatsApp <...>") unless
 * RESEND_FROM_EMAIL already carries one ("Name <address>").
 */
function fromAddress(fromName) {
    const from = process.env.RESEND_FROM_EMAIL;
    if (!fromName || !from || from.includes("<")) return from;
    return `${fromName} <${from.trim()}>`;
}

export async function sendEmail(to, subject, html, attachments, { fromName } = {}) {
    try {
        const response = await getResendClient().emails.send({
            from: fromAddress(fromName),
            to,
            subject,
            html,
            ...(attachments?.length && { attachments }),
        });
        if (response.error) throw response.error;
        return response.data;
    } catch (error) {
        console.error("Error sending email via Resend:", error);
        throw error;
    }
}
