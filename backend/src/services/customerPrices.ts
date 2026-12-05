import { redisClient } from "../config/redis.js"
import { getGeneralItemIds } from "./generalItems.js"

/**
 * Each customer's own prices, learned from what they were actually charged.
 * Every time an invoice is sent (marked as sent, or paid as a draft), each
 * item's price on it counts once for that customer. The price an item was
 * sold to them at most often is their price for it (on a tie, the one used
 * most recently), and a new invoice for them starts each item at that
 * price instead of the catalog's.
 *
 * Bookkeeping in Redis only; nothing in Zoho changes. General items are left
 * out (their price depends on what's written on the line), and so are free
 * lines (price 0), so a one-off gift never becomes the usual price.
 *
 *   customer-prices:<customer id>        → hash "<item id>|<price>" → times sold at that price
 *   customer-prices-last:<customer id>   → hash "<item id>|<price>" → when last sold at it (ms)
 *   customer-prices:invoice:<invoice id> → JSON { customer_id, prices: { item id: [price, ...] } }
 *
 * The per-invoice record is what that invoice added, so it can be taken back
 * out exactly: when the invoice is voided, or replaced when a sent invoice's
 * items, prices or customer are changed afterwards.
 */

const countsKey = (customerId: string) => `customer-prices:${customerId}`
const lastKey = (customerId: string) => `customer-prices-last:${customerId}`
const invoiceKey = (invoiceId: string) => `customer-prices:invoice:${invoiceId}`

type InvoicePrices = { customer_id: string; prices: Record<string, number[]> }

const roundPrice = (rate: number) => Math.round(rate * 100) / 100
const field = (itemId: string, rate: number) => `${itemId}|${roundPrice(rate)}`

/** The distinct prices each counted item was sold at on this invoice. */
async function pricesOn(invoice: any): Promise<Record<string, number[]>> {
    const general = new Set(await getGeneralItemIds())
    const prices: Record<string, number[]> = {}
    for (const line of invoice?.line_items ?? []) {
        const itemId = String(line?.item_id ?? "")
        const rate = roundPrice(Number(line?.rate))
        if (!itemId || general.has(itemId) || !(rate > 0)) continue
        const list = (prices[itemId] ??= [])
        if (!list.includes(rate)) list.push(rate)
    }
    return prices
}

async function removeContribution(invoiceId: string) {
    const raw = await redisClient.get(invoiceKey(invoiceId))
    if (!raw) return
    const recorded = JSON.parse(raw) as InvoicePrices
    for (const [itemId, rates] of Object.entries(recorded.prices)) {
        for (const rate of rates) {
            const left = await redisClient.hIncrBy(countsKey(recorded.customer_id), field(itemId, rate), -1)
            if (left <= 0) {
                await redisClient.hDel(countsKey(recorded.customer_id), field(itemId, rate))
                await redisClient.hDel(lastKey(recorded.customer_id), field(itemId, rate))
            }
        }
    }
    await redisClient.del(invoiceKey(invoiceId))
}

/**
 * Counts a sent invoice's prices for its customer, replacing whatever this
 * invoice counted before (so recording it again never counts it twice).
 * Drafts and voided invoices count nothing. Never throws: a failure here must
 * not fail sending the invoice.
 */
export async function recordInvoicePrices(invoice: any): Promise<void> {
    try {
        const invoiceId = String(invoice?.invoice_id ?? "")
        const customerId = String(invoice?.customer_id ?? "")
        if (!invoiceId) return
        await removeContribution(invoiceId)
        if (!customerId || invoice.status === "draft" || invoice.status === "void") return

        const prices = await pricesOn(invoice)
        if (Object.keys(prices).length === 0) return
        const now = Date.now()
        for (const [itemId, rates] of Object.entries(prices)) {
            for (const rate of rates) {
                await redisClient.hIncrBy(countsKey(customerId), field(itemId, rate), 1)
                await redisClient.hSet(lastKey(customerId), field(itemId, rate), String(now))
            }
        }
        await redisClient.set(invoiceKey(invoiceId), JSON.stringify({ customer_id: customerId, prices } satisfies InvoicePrices))
    } catch (error) {
        console.error("Failed to record customer prices", error)
    }
}

/** Takes a voided invoice's prices back out of its customer's counts. Never throws. */
export async function forgetInvoicePrices(invoiceId: string): Promise<void> {
    try {
        await removeContribution(invoiceId)
    } catch (error) {
        console.error("Failed to forget customer prices", error)
    }
}

export type CustomerPrice = { rate: number; times: number; of: number }

/**
 * The customer's price for each item they've been sold: the one used most
 * often, on a tie the one used last. `times` is how often that price was
 * used and `of` how often the item was sold to them at all.
 */
export async function getCustomerPrices(customerId: string): Promise<Record<string, CustomerPrice>> {
    const [counts, last] = await Promise.all([
        redisClient.hGetAll(countsKey(customerId)),
        redisClient.hGetAll(lastKey(customerId)),
    ])
    const best: Record<string, CustomerPrice & { at: number }> = {}
    const totals: Record<string, number> = {}
    for (const [key, rawCount] of Object.entries(counts)) {
        const split = key.lastIndexOf("|")
        const itemId = key.slice(0, split)
        const rate = Number(key.slice(split + 1))
        const times = Number(rawCount)
        if (!itemId || !(rate > 0) || !(times > 0)) continue
        totals[itemId] = (totals[itemId] ?? 0) + times
        const at = Number(last[key]) || 0
        const current = best[itemId]
        if (!current || times > current.times || (times === current.times && at > current.at)) {
            best[itemId] = { rate, times, of: 0, at }
        }
    }
    return Object.fromEntries(
        Object.entries(best).map(([itemId, { rate, times }]) => [itemId, { rate, times, of: totals[itemId] ?? times }]),
    )
}
