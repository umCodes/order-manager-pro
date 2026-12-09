import type { Request, Response } from "express";
import { requireAccessToken } from "../utils/requireAccessToken.js";
import { businessDayKey, daysAgoInBusinessTimezone } from "../utils/businessDate.js";
import {
    MAX_RECEIPT_BYTES,
    RECEIPT_TYPES,
    ZohoAttachExpenseReceipt,
    ZohoCreateExpense,
    ZohoDeleteExpense,
    ZohoGetExpense,
    ZohoGetExpenseCategories,
    ZohoGetExpenseReceipt,
    ZohoListExpenses,
    ZohoUpdateExpense,
} from "../services/zoho/expenses.js";

export { MAX_RECEIPT_BYTES };

function errorMessage(error: unknown, fallback: string) {
    return error instanceof Error ? error.message : fallback;
}

function parseAmount(value: unknown): number {
    const amount = Math.round(Number(value) * 100) / 100;
    if (!Number.isFinite(amount) || amount <= 0) throw new Error("Enter an amount more than 0");
    return amount;
}

function parseCategory(value: unknown): string {
    const accountId = String(value ?? "").trim();
    if (!accountId) throw new Error("Choose the expense type");
    return accountId;
}

function parseDescription(value: unknown): string {
    return String(value ?? "").trim().slice(0, 500);
}

/** The uploaded receipt (raw bytes, `X-File-Type` header), checked. */
function readReceipt(req: Request): { file: Buffer; mimeType: string } {
    const file = req.body;
    if (!Buffer.isBuffer(file) || file.length === 0) throw new Error("Add a photo of the receipt");
    if (file.length > MAX_RECEIPT_BYTES) throw new Error("The receipt is too large (5 MB at most)");
    const mimeType = String(req.get("X-File-Type") || "").split(";")[0]!.trim().toLowerCase();
    if (!RECEIPT_TYPES[mimeType]) throw new Error("The receipt must be a photo (JPEG or PNG) or a PDF");
    return { file, mimeType };
}

/** `GET /expenses?days=30` — the expenses of the last `days` days (1–365), newest first. */
export async function listExpenses(req: Request, res: Response) {
    try {
        const accessToken = requireAccessToken(req, "A problem occured fetching expenses");
        const days = Math.min(365, Math.max(1, Math.floor(Number(req.query.days) || 30)));
        const expenses = await ZohoListExpenses(accessToken, daysAgoInBusinessTimezone(days));
        res.status(200).json({ expenses });
    } catch (error) {
        console.error("Error fetching expenses:", error);
        res.status(400).json({ error: errorMessage(error, "Failed to fetch expenses") });
    }
}

/** `GET /expenses/categories?refresh=1` — the expense types to choose from. */
export async function listExpenseCategories(req: Request, res: Response) {
    try {
        const accessToken = requireAccessToken(req, "A problem occured fetching expense types");
        const categories = await ZohoGetExpenseCategories(accessToken, req.query.refresh === "1");
        res.status(200).json({ categories });
    } catch (error) {
        console.error("Error fetching expense categories:", error);
        res.status(400).json({ error: errorMessage(error, "Failed to fetch expense types") });
    }
}

/**
 * `POST /expenses?amount=&account_id=&description=` with the receipt as the
 * raw body — records the expense, dated today (the business day), with its
 * receipt. Both or neither: if Zoho won't take the receipt, the expense just
 * created is deleted again, so there's never an expense without its proof.
 */
export async function createExpense(req: Request, res: Response) {
    try {
        const accessToken = requireAccessToken(req, "A problem occured recording the expense");
        const amount = parseAmount(req.query.amount);
        const accountId = parseCategory(req.query.account_id);
        const description = parseDescription(req.query.description);
        const { file, mimeType } = readReceipt(req);

        const expense = await ZohoCreateExpense(accessToken, { amount, account_id: accountId, date: businessDayKey(), description });
        try {
            await ZohoAttachExpenseReceipt(accessToken, expense.expense_id, file, mimeType);
        } catch (error) {
            await ZohoDeleteExpense(accessToken, expense.expense_id).catch((rollbackError) =>
                console.error("Failed to remove the expense whose receipt didn't upload:", rollbackError),
            );
            throw new Error(`The receipt didn't upload, so nothing was saved: ${errorMessage(error, "unknown error")}`);
        }

        res.status(201).json({ expense: { ...expense, has_receipt: true } });
    } catch (error) {
        console.error("Error recording expense:", error);
        res.status(400).json({ error: errorMessage(error, "Failed to record the expense") });
    }
}

/** `PUT /expenses/:id` — `{ amount, account_id, description? }`; the date stays as it was. */
export async function updateExpense(req: Request, res: Response) {
    const id = req.params.id as string;
    try {
        const accessToken = requireAccessToken(req, "A problem occured updating the expense");
        const amount = parseAmount(req.body?.amount);
        const accountId = parseCategory(req.body?.account_id);
        const description = parseDescription(req.body?.description);

        const before = await ZohoGetExpense(accessToken, id);
        const expense = await ZohoUpdateExpense(accessToken, id, { amount, account_id: accountId, date: before.date, description });
        res.status(200).json({ expense: { ...expense, has_receipt: expense.has_receipt || before.has_receipt } });
    } catch (error) {
        console.error("Error updating expense:", error);
        res.status(400).json({ error: errorMessage(error, "Failed to update the expense") });
    }
}

/** `POST /expenses/:id/receipt` with the new receipt as the raw body — replaces the receipt. */
export async function replaceExpenseReceipt(req: Request, res: Response) {
    const id = req.params.id as string;
    try {
        const accessToken = requireAccessToken(req, "A problem occured uploading the receipt");
        const { file, mimeType } = readReceipt(req);
        await ZohoAttachExpenseReceipt(accessToken, id, file, mimeType);
        res.status(200).json({ ok: true });
    } catch (error) {
        console.error("Error replacing expense receipt:", error);
        res.status(400).json({ error: errorMessage(error, "Failed to upload the receipt") });
    }
}

/** `GET /expenses/:id/receipt` — the receipt file, from Zoho. */
export async function getExpenseReceipt(req: Request, res: Response) {
    const id = req.params.id as string;
    try {
        const accessToken = requireAccessToken(req, "A problem occured fetching the receipt");
        const { buffer, contentType } = await ZohoGetExpenseReceipt(accessToken, id);
        res.set("Content-Type", contentType);
        res.set("Cache-Control", "private, max-age=300");
        res.send(buffer);
    } catch (error) {
        console.error("Error fetching expense receipt:", error);
        res.status(404).json({ error: errorMessage(error, "Failed to fetch the receipt") });
    }
}

/**
 * `DELETE /expenses/:id` — `{ confirm: "delete" }` is required, so a stray
 * call can't remove an expense. Deleting can't be undone.
 */
export async function deleteExpense(req: Request, res: Response) {
    const id = req.params.id as string;
    try {
        const accessToken = requireAccessToken(req, "A problem occured deleting the expense");
        if (req.body?.confirm !== "delete") throw new Error('Deleting an expense needs { confirm: "delete" }');
        await ZohoDeleteExpense(accessToken, id);
        res.status(200).json({ ok: true });
    } catch (error) {
        console.error("Error deleting expense:", error);
        res.status(400).json({ error: errorMessage(error, "Failed to delete the expense") });
    }
}
