import type { Request, Response } from "express";
import {
  ZohoGetInvoiceById,
  ZohoUpdateInvoice,
  splitInvoiceToSelectedItems,
} from "../../services/zoho/invoices/index.js";
import {
  sendInvoiceTelegramMessage,
  updateInvoiceDateTelegramMessage,
} from "../../services/telegram/invoices/index.js";
import { redisClient } from "../../config/redis.js";
import { businessDayKey } from "../../utils/businessDate.js";
import { excludeInternalLineItems } from "../../utils/internalLineItems.js";
import { requireAccessToken } from "../../utils/requireAccessToken.js";
import { deleteCache } from "../../utils/cache.js";
import { invoiceUpdateReason } from "../../utils/invoiceUpdateReason.js";
import { sortLineItemsByCategory } from "../../services/lineItemOrder.js";
import { recordReportDraft, refreshReportInvoice } from "../../services/dailyReport/store.js";
import { recordInvoicePrices } from "../../services/customerPrices.js";

/**
 * Reschedules an invoice and edits its existing channel message in place, so
 * the team sees the new day on the original message rather than a duplicate.
 * An empty date resets it to the current business day (4am to 4am). When the message couldn't be edited a
 * fresh one is sent and its id stored instead.
 */
export async function updateInvoiceDate(req: Request, res: Response) {
  const id  = req.params.id as string;
  const date = req.body.date;
  const reason = req.body.reason;

  try {
    const access_token = requireAccessToken(req, "A problem occured updating the invoice");
    if (!id) throw new Error("id not provided");

    const newDate = date || businessDayKey();
    await ZohoUpdateInvoice(access_token, id, {
      date: newDate,
      reason: invoiceUpdateReason(reason, `Date changed to ${newDate}`),
    });
    const invoice = await ZohoGetInvoiceById(access_token, id);

    if (!date) invoice.date = undefined

    const telegramLineItems = excludeInternalLineItems(invoice.line_items);

    const existingMessageId = await redisClient.get(String(invoice.invoice_id));

    const { message, edited } = await updateInvoiceDateTelegramMessage(
      invoice,
      telegramLineItems,
      existingMessageId ? Number(existingMessageId) : null,
    );

    if (!edited) {
      await redisClient.set(String(invoice.invoice_id), String(message.message_id));
    }

    await refreshReportInvoice(invoice);
    res.status(200).json({ invoice });
  } catch (error) {
    console.error(error);
    res.status(400).json({
      error: error instanceof Error ? error.message : "Failed to update invoice date",
    });
  }
}

/**
 * Persists edited line items on an existing invoice. Zoho's PUT invoices/{id}
 * replaces the entire line_items array, so callers must always send the full
 * current set of line items, not just the edited ones. Deliberately has no
 * Telegram/Redis side effects, unlike createInvoice's update path — this is a
 * quiet correction, not a re-send. `reason` is forwarded to Zoho, which
 * requires it once the invoice is no longer a draft. Line items are sorted
 * by category priority, then name.
 */
export async function updateInvoiceLineItems(req: Request, res: Response) {
  const id = req.params.id as string;

  try {
    const access_token = requireAccessToken(req, "A problem occured updating the invoice");
    if (!id) throw new Error("id not provided");

    const { line_items, reason } = req.body ?? {};
    if (!Array.isArray(line_items) || line_items.length === 0) {
      throw new Error("line_items (non-empty array) is required");
    }

    const sortedLineItems = await sortLineItemsByCategory(access_token, line_items);
    const zohoLineItems = sortedLineItems.map((item: any) => ({
      item_id: item.item_id,
      description: item.description,
      quantity: item.quantity,
      rate: item.rate,
      unit: item.unit,
    }));

    const invoice = await ZohoUpdateInvoice(access_token, id, {
      line_items: zohoLineItems,
      reason: invoiceUpdateReason(reason, "Items updated"),
    });
    // A sent invoice's total is part of the customer's balance due in the cached list,
    // and its prices count toward the customer's own prices (recounted with the edit).
    if (invoice.status !== "draft") {
      deleteCache("customers");
      await recordInvoicePrices(invoice);
    }

    await refreshReportInvoice(invoice);
    res.status(200).json({ invoice });
  } catch (error) {
    console.error(error);
    res.status(400).json({
      error: error instanceof Error ? error.message : "Failed to update invoice line items",
    });
  }
}

/**
 * Reassigns an invoice to a different customer, e.g. when it was created
 * against the wrong contact. `reason` is forwarded to Zoho, which requires
 * it once the invoice is no longer a draft.
 */
export async function updateInvoiceCustomer(req: Request, res: Response) {
  const id = req.params.id as string;

  try {
    const access_token = requireAccessToken(req, "A problem occured updating the invoice customer");
    if (!id) throw new Error("id not provided");

    const { customer_id, reason } = req.body ?? {};
    if (!customer_id) throw new Error("customer_id not provided");

    await ZohoUpdateInvoice(access_token, id, { customer_id, reason: invoiceUpdateReason(reason, "Customer changed") });
    const invoice = await ZohoGetInvoiceById(access_token, id);
    // Moving a sent invoice shifts balance due between two customers in the cached list,
    // and its prices move to the new customer's own prices.
    if (invoice.status !== "draft") {
      deleteCache("customers");
      await recordInvoicePrices(invoice);
    }

    await refreshReportInvoice(invoice);
    res.status(200).json({ invoice });
  } catch (error) {
    console.error(error);
    res.status(400).json({
      error: error instanceof Error ? error.message : "Failed to update invoice customer",
    });
  }
}

/**
 * Trims an invoice down to the selected line items. With `create_new_draft`
 * the leftovers become a new draft, which gets its own channel message.
 */
export async function splitInvoice(req: Request, res: Response) {
  const id = req.params.id as string;

  try {
    const access_token = requireAccessToken(req, "A problem occured splitting the invoice");
    if (!id) throw new Error("id not provided");

    const { selected_line_item_ids, create_new_draft, new_draft_date } = req.body ?? {};
    if (!Array.isArray(selected_line_item_ids) || selected_line_item_ids.length === 0) {
      throw new Error("selected_line_item_ids (non-empty array) is required");
    }
    if (new_draft_date !== undefined && (typeof new_draft_date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(new_draft_date))) {
      throw new Error("new_draft_date must be a YYYY-MM-DD date");
    }

    const { invoice, newDraft } = await splitInvoiceToSelectedItems(
      access_token,
      id,
      selected_line_item_ids.map(String),
      !!create_new_draft,
      new_draft_date,
    );

    await refreshReportInvoice(invoice);
    // A sent invoice trimmed down counts only the lines it still has toward the customer's prices.
    if (invoice.status !== "draft") await recordInvoicePrices(invoice);
    if (newDraft) {
      await recordReportDraft(newDraft);
      const newDraftTelegramLineItems = excludeInternalLineItems(newDraft.line_items);
      const telegramMessage = await sendInvoiceTelegramMessage(newDraft, newDraftTelegramLineItems);
      await redisClient.set(String(newDraft.invoice_id), String(telegramMessage.message_id));
    }

    res.status(200).json({ invoice, newDraft });
  } catch (error) {
    console.error(error);
    res.status(400).json({
      error: error instanceof Error ? error.message : "Failed to split invoice",
    });
  }
}
