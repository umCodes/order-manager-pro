import { Resend } from "resend";

let client;

function getResendClient() {
    if (!client) client = new Resend(process.env.RESEND_API_KEY);
    return client;
}

/**
 * The sender, with `fromName` as its display name ("Al Noor Trading <...>"),
 * replacing any name RESEND_FROM_EMAIL carries; the address stays the same.
 */
function fromAddress(fromName) {
    const from = process.env.RESEND_FROM_EMAIL;
    if (!fromName || !from) return from;
    const address = from.match(/<([^>]+)>/)?.[1] ?? from;
    // Quoted, without characters that would break the header.
    const name = String(fromName).replace(/["<>\\\r\n]/g, " ").replace(/\s+/g, " ").trim();
    return name ? `"${name}" <${address.trim()}>` : from;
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
